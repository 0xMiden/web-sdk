use alloc::collections::BTreeMap;
use core::num::NonZeroU32;

use js_export_macro::js_export;
#[cfg(feature = "browser")]
use js_sys::Reflect;
use miden_client::account::standards::auth::{FeeConversionInfo, MultisigAuthArgs};
use miden_client::account::{AccountComponentInterfaceExt, AccountId as NativeAccountId};
use miden_client::agglayer::B2AggNote;
use miden_client::asset::{AssetAmount, FungibleAsset};
use miden_client::crypto::FeltRng;
use miden_client::note::{
    BlockNumber,
    Note as NativeNote,
    NoteAssets as NativeNoteAssets,
    NoteScript as NativeNoteScript,
    PswapNote,
};
#[cfg(feature = "testing")]
use miden_client::transaction::LocalTransactionProver;
use miden_client::transaction::{
    AccountComponentInterface,
    BatchBuilderError,
    ChainAnchorError,
    ForeignAccount as NativeForeignAccount,
    PaymentNoteDescription,
    ProvenTransaction as NativeProvenTransaction,
    PswapTransactionData,
    SwapTransactionData,
    TransactionExecutorError,
    TransactionRequest as NativeTransactionRequest,
    TransactionRequestBuilder as NativeTransactionRequestBuilder,
    TransactionSummary as NativeTransactionSummary,
};
use miden_client::usdcx::note::xreserve_burn::XReserveBurnNote;
use miden_client::{Client, ClientError, Word as NativeWord};
#[cfg(feature = "browser")]
use wasm_bindgen::JsValue;

#[cfg(feature = "nodejs")]
use crate::BATCH_SUBMISSION_OUTCOME_UNKNOWN;
use crate::models::NoteType;
use crate::models::account_id::AccountId;
use crate::models::advice_inputs::AdviceInputs;
use crate::models::batch_item::BatchItem;
use crate::models::chain_anchor::ChainAnchor;
use crate::models::eth_address::EthAddress;
use crate::models::felt::Felt;
use crate::models::foreign_account::ForeignAccount;
use crate::models::miden_arrays::{FeltArray, ForeignAccountArray, NoteScriptArray};
use crate::models::note::{Note, xreserve_burn_items};
use crate::models::note_script::NoteScript;
use crate::models::proven_batch_submission::ProvenBatchSubmission;
use crate::models::proven_transaction::ProvenTransaction;
use crate::models::provers::TransactionProver;
use crate::models::transaction_id::TransactionId;
use crate::models::transaction_request::TransactionRequest;
use crate::models::transaction_request::transaction_request_builder::TransactionRequestBuilder;
use crate::models::transaction_result::TransactionResult;
use crate::models::transaction_script::TransactionScript;
use crate::models::transaction_store_update::TransactionStoreUpdate;
use crate::models::transaction_summary::TransactionSummary;
use crate::models::word::Word;
use crate::platform::{
    JsErr,
    from_str_err,
    from_str_err_with_code,
    js_u64_to_u64,
    maybe_wrap_send,
};
use crate::{WebClient, js_error_with_context, js_post_submit_error};

/// Outcome envelope for Node.js batch submit and retry calls. An indeterminate
/// admission populates `error_message`, `error_code`, `submission`, and
/// `transaction_ids` so `wrapClient` can throw a JS `Error` carrying those
/// properties, matching the browser in-thread shape.
#[cfg(feature = "nodejs")]
#[napi_derive::napi(object, object_from_js = false)]
pub struct NodeBatchSubmitOutcome {
    pub block_number: Option<u32>,
    pub error_message: Option<String>,
    pub error_code: Option<String>,
    pub submission: Option<ProvenBatchSubmission>,
    pub transaction_ids: Option<Vec<String>>,
}

#[js_export]
impl WebClient {
    #[js_export(js_name = "newMintTransactionRequest")]
    pub async fn new_mint_transaction_request(
        &self,
        target_account_id: &AccountId,
        faucet_id: &AccountId,
        note_type: NoteType,
        amount: JsU64,
    ) -> Result<TransactionRequest, JsErr> {
        let amount = js_u64_to_u64(amount)?;
        let fungible_asset = FungibleAsset::new(faucet_id.into(), amount)
            .map_err(|err| js_error_with_context(err, "failed to create fungible asset"))?;

        let mint_transaction_request = {
            let mut guard = self.get_mut_inner().await;
            let client = guard.as_mut().ok_or_else(|| {
                from_str_err("Client not initialized while generating transaction request")
            })?;

            // The faucet executes a mint, so it is the account whose auth procedure reads the
            // conversion info.
            let builder = fee_aware_builder(client, faucet_id.into()).await?;
            builder
                .build_mint_fungible_asset(
                    fungible_asset,
                    target_account_id.into(),
                    note_type.into(),
                    client.rng(),
                )
                .map_err(|err| {
                    js_error_with_context(err, "failed to create mint transaction request")
                })?
        };

        Ok(mint_transaction_request.into())
    }

    #[js_export(js_name = "newSendTransactionRequest")]
    #[allow(clippy::too_many_arguments)]
    pub async fn new_send_transaction_request(
        &self,
        sender_account_id: &AccountId,
        target_account_id: &AccountId,
        faucet_id: &AccountId,
        note_type: NoteType,
        amount: JsU64,
        recall_height: Option<u32>,
        timelock_height: Option<u32>,
    ) -> Result<TransactionRequest, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| {
            from_str_err("Client not initialized while generating transaction request")
        })?;

        let amount = js_u64_to_u64(amount)?;
        let fungible_asset = FungibleAsset::new(faucet_id.into(), amount)
            .map_err(|err| js_error_with_context(err, "failed to create fungible asset"))?;

        let mut payment_description = PaymentNoteDescription::new(
            vec![fungible_asset.into()],
            sender_account_id.into(),
            target_account_id.into(),
        );

        if let Some(recall_height) = recall_height {
            payment_description =
                payment_description.with_reclaim_height(BlockNumber::from(recall_height));
        }

        if let Some(height) = timelock_height {
            payment_description =
                payment_description.with_timelock_height(BlockNumber::from(height));
        }

        let builder = fee_aware_builder(client, sender_account_id.into()).await?;
        let send_transaction_request = builder
            .build_pay_to_id(payment_description, note_type.into(), client.rng())
            .map_err(|err| {
                js_error_with_context(err, "failed to create send transaction request")
            })?;

        Ok(send_transaction_request.into())
    }

    /// Builds a transaction request that bridges a fungible asset out to another network via the
    /// `AggLayer`.
    ///
    /// The request emits a single public B2AGG (Bridge-to-AggLayer) note holding `amount` units of
    /// the `faucet_id` asset. The note is consumed by `bridge_account_id`, which burns the asset so
    /// it can be claimed at `destination_address` (an Ethereum address) on the AggLayer-assigned
    /// `destination_network`.
    #[js_export(js_name = "newB2AggTransactionRequest")]
    #[allow(clippy::too_many_arguments)]
    pub async fn new_b2agg_transaction_request(
        &self,
        sender_account_id: &AccountId,
        bridge_account_id: &AccountId,
        faucet_id: &AccountId,
        amount: JsU64,
        destination_network: u32,
        destination_address: &EthAddress,
    ) -> Result<TransactionRequest, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| {
            from_str_err("Client not initialized while generating transaction request")
        })?;

        let amount = js_u64_to_u64(amount)?;
        let fungible_asset = FungibleAsset::new(faucet_id.into(), amount)
            .map_err(|err| js_error_with_context(err, "failed to create fungible asset"))?;
        let note_assets = NativeNoteAssets::new(vec![fungible_asset.into()])
            .map_err(|err| js_error_with_context(err, "failed to create b2agg note assets"))?;

        let b2agg_note = B2AggNote::create(
            destination_network,
            destination_address.into(),
            note_assets,
            bridge_account_id.into(),
            sender_account_id.into(),
            client.rng(),
        )
        .map_err(|err| js_error_with_context(err, "failed to create b2agg note"))?;

        let builder = fee_aware_builder(client, sender_account_id.into()).await?;
        let b2agg_transaction_request =
            builder.own_output_notes(vec![b2agg_note]).build().map_err(|err| {
                js_error_with_context(err, "failed to create b2agg transaction request")
            })?;

        Ok(b2agg_transaction_request.into())
    }

    /// Builds a transaction request that withdraws `USDCx` through Circle xReserve.
    ///
    /// The request emits a single public xReserve burn note holding `amount` units of the
    /// `faucet_id` asset. The faucet consumes and burns it, and Circle releases USDC to
    /// `destination_recipient` (32 bytes) on `destination_domain`.
    #[js_export(js_name = "newXReserveBurnTransactionRequest")]
    pub async fn new_xreserve_burn_transaction_request(
        &self,
        sender_account_id: &AccountId,
        faucet_id: &AccountId,
        amount: JsU64,
        destination_domain: u32,
        destination_recipient: Vec<u8>,
    ) -> Result<TransactionRequest, JsErr> {
        let items = xreserve_burn_items(destination_domain, destination_recipient)?;
        let amount = AssetAmount::new(js_u64_to_u64(amount)?)
            .map_err(|err| js_error_with_context(err, "failed to create burn amount"))?;

        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| {
            from_str_err("Client not initialized while generating transaction request")
        })?;

        let burn_note = XReserveBurnNote::create(
            sender_account_id.into(),
            faucet_id.into(),
            amount,
            items,
            client.rng(),
        )
        .map_err(|err| js_error_with_context(err, "failed to create xreserve burn note"))?;

        let builder = fee_aware_builder(client, sender_account_id.into()).await?;
        let request = builder.own_output_notes(vec![burn_note]).build().map_err(|err| {
            js_error_with_context(err, "failed to create xreserve burn transaction request")
        })?;

        Ok(request.into())
    }

    /// Builds a transaction request that registers custom note scripts in the node's script
    /// registry, so a network account can later run them.
    ///
    /// The request emits one public note per script, with no assets and no storage. Submit it from
    /// `sender_account_id` before the network transaction that needs the scripts: the submit
    /// methods never register the scripts a request declares through `withExpectedNtxScripts`.
    #[js_export(js_name = "newRegisterNoteScriptsTransactionRequest")]
    pub async fn new_register_note_scripts_transaction_request(
        &self,
        sender_account_id: &AccountId,
        scripts: NoteScriptArray,
    ) -> Result<TransactionRequest, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| {
            from_str_err("Client not initialized while generating transaction request")
        })?;

        let items: Vec<NoteScript> = scripts.into();
        let native_scripts: Vec<NativeNoteScript> = items.into_iter().map(Into::into).collect();

        let builder = fee_aware_builder(client, sender_account_id.into()).await?;
        let request = builder
            .build_register_note_scripts(sender_account_id.into(), native_scripts, client.rng())
            .map_err(|err| {
                js_error_with_context(err, "failed to create register note scripts request")
            })?;

        Ok(request.into())
    }

    #[js_export(js_name = "newSwapTransactionRequest")]
    #[allow(clippy::too_many_arguments)]
    pub async fn new_swap_transaction_request(
        &self,
        sender_account_id: &AccountId,
        offered_asset_faucet_id: &AccountId,
        offered_asset_amount: JsU64,
        requested_asset_faucet_id: &AccountId,
        requested_asset_amount: JsU64,
        note_type: NoteType,
        payback_note_type: NoteType,
    ) -> Result<TransactionRequest, JsErr> {
        let offered_asset_amount = js_u64_to_u64(offered_asset_amount)?;
        let offered_fungible_asset =
            FungibleAsset::new(offered_asset_faucet_id.into(), offered_asset_amount)
                .map_err(|err| {
                    js_error_with_context(err, "failed to create offered fungible asset")
                })?
                .into();

        let requested_asset_amount = js_u64_to_u64(requested_asset_amount)?;
        let requested_fungible_asset =
            FungibleAsset::new(requested_asset_faucet_id.into(), requested_asset_amount)
                .map_err(|err| {
                    js_error_with_context(err, "failed to create requested fungible asset")
                })?
                .into();

        let swap_transaction_data = SwapTransactionData::new(
            sender_account_id.into(),
            offered_fungible_asset,
            requested_fungible_asset,
        );

        let swap_transaction_request = {
            let mut guard = self.get_mut_inner().await;
            let client = guard.as_mut().ok_or_else(|| {
                from_str_err("Client not initialized while generating transaction request")
            })?;

            let builder = fee_aware_builder(client, sender_account_id.into()).await?;
            builder
                .build_swap(
                    &swap_transaction_data,
                    note_type.into(),
                    payback_note_type.into(),
                    client.rng(),
                )
                .map_err(|err| {
                    js_error_with_context(err, "failed to create swap transaction request")
                })?
        };

        Ok(swap_transaction_request.into())
    }

    #[js_export(js_name = "newPswapCreateTransactionRequest")]
    #[allow(clippy::too_many_arguments)]
    pub async fn new_pswap_create_transaction_request(
        &self,
        creator_account_id: &AccountId,
        offered_asset_faucet_id: &AccountId,
        offered_asset_amount: JsU64,
        requested_asset_faucet_id: &AccountId,
        requested_asset_amount: JsU64,
        note_type: NoteType,
        payback_note_type: NoteType,
    ) -> Result<TransactionRequest, JsErr> {
        let offered_asset_amount = js_u64_to_u64(offered_asset_amount)?;
        let offered_fungible_asset =
            FungibleAsset::new(offered_asset_faucet_id.into(), offered_asset_amount).map_err(
                |err| js_error_with_context(err, "failed to create offered fungible asset"),
            )?;

        let requested_asset_amount = js_u64_to_u64(requested_asset_amount)?;
        let requested_fungible_asset =
            FungibleAsset::new(requested_asset_faucet_id.into(), requested_asset_amount).map_err(
                |err| js_error_with_context(err, "failed to create requested fungible asset"),
            )?;

        let pswap_transaction_data = PswapTransactionData::new(
            creator_account_id.into(),
            offered_fungible_asset,
            requested_fungible_asset,
        );

        let pswap_transaction_request = {
            let mut guard = self.get_mut_inner().await;
            let client = guard.as_mut().ok_or_else(|| {
                from_str_err("Client not initialized while generating transaction request")
            })?;

            let builder = fee_aware_builder(client, creator_account_id.into()).await?;
            builder
                .build_pswap_create(
                    &pswap_transaction_data,
                    note_type.into(),
                    payback_note_type.into(),
                    // V1 limitation: PSWAP notes always use no attachment — it
                    // is not yet exposed to JS callers. Follow-up: surface an
                    // optional `attachment` field on PswapCreateOptions in a
                    // non-breaking way. Until then, do not change this `None`
                    // without bumping existing PSWAP note compatibility.
                    //
                    // (`NoteAttachment::default()` no longer exists on the
                    // 0.15 surface — `Option::None` is the new way to say
                    // "no attachment".)
                    None,
                    client.rng(),
                )
                .map_err(|err| {
                    js_error_with_context(err, "failed to create PSWAP create transaction request")
                })?
        };

        Ok(pswap_transaction_request.into())
    }

    #[js_export(js_name = "newPswapConsumeTransactionRequest")]
    pub async fn new_pswap_consume_transaction_request(
        &self,
        pswap_note: &Note,
        consumer_account_id: &AccountId,
        account_fill_amount: JsU64,
        note_fill_amount: JsU64,
    ) -> Result<TransactionRequest, JsErr> {
        let native_pswap_note: NativeNote = pswap_note.into();
        let pswap = PswapNote::try_from(&native_pswap_note)
            .map_err(|err| js_error_with_context(err, "invalid PSWAP note"))?;

        let account_fill_amount = AssetAmount::new(js_u64_to_u64(account_fill_amount)?)
            .map_err(|err| js_error_with_context(err, "invalid account fill amount"))?;
        let note_fill_amount = AssetAmount::new(js_u64_to_u64(note_fill_amount)?)
            .map_err(|err| js_error_with_context(err, "invalid note fill amount"))?;

        // miden-client 0.16 treats an overfill as a full fill. Keep the web client's existing
        // contract, which rejects fills outside the open order amount, and validate the combined
        // account/note fill before handing it to the native request builder.
        let total_fill_amount = (account_fill_amount + note_fill_amount)
            .map_err(|err| js_error_with_context(err, "invalid total fill amount"))?;
        if total_fill_amount == AssetAmount::ZERO {
            return Err(from_str_err("Fill amount must be greater than 0"));
        }

        let requested_amount = pswap.storage().min_requested_asset().amount();
        if total_fill_amount > requested_amount {
            return Err(from_str_err(&format!(
                "Fill amount {total_fill_amount} exceeds requested amount {requested_amount}"
            )));
        }

        let pswap_transaction_request = {
            let mut guard = self.get_mut_inner().await;
            let client = guard.as_mut().ok_or_else(|| {
                from_str_err("Client not initialized while generating transaction request")
            })?;

            // The consumer executes the fill, so it is the account whose auth procedure reads
            // the conversion info.
            let builder = fee_aware_builder(client, consumer_account_id.into()).await?;
            builder
                .build_pswap_consume(
                    &native_pswap_note,
                    consumer_account_id.into(),
                    account_fill_amount,
                    note_fill_amount,
                )
                .map_err(|err| {
                    js_error_with_context(err, "failed to create PSWAP consume transaction request")
                })?
        };

        Ok(pswap_transaction_request.into())
    }

    #[js_export(js_name = "newPswapCancelTransactionRequest")]
    pub async fn new_pswap_cancel_transaction_request(
        &self,
        pswap_note: &Note,
        creator_account_id: &AccountId,
    ) -> Result<TransactionRequest, JsErr> {
        let native_pswap_note: NativeNote = pswap_note.into();

        let pswap_transaction_request = {
            let mut guard = self.get_mut_inner().await;
            let client = guard.as_mut().ok_or_else(|| {
                from_str_err("Client not initialized while generating transaction request")
            })?;

            // The creator executes the cancellation, so it is the account whose auth procedure
            // reads the conversion info.
            let builder = fee_aware_builder(client, creator_account_id.into()).await?;
            builder
                .build_pswap_cancel(native_pswap_note, creator_account_id.into())
                .map_err(|err| {
                    js_error_with_context(err, "failed to create PSWAP cancel transaction request")
                })?
        };

        Ok(pswap_transaction_request.into())
    }

    /// Executes a transaction specified by the request against the specified account,
    /// proves it, submits it to the network, and updates the local database.
    ///
    /// Uses the prover configured for this client. It submits exactly this request: scripts the
    /// request declares through `withExpectedNtxScripts` are not registered here, so submit
    /// `newRegisterNoteScriptsTransactionRequest` first.
    ///
    /// If the transaction utilizes foreign account data, there is a chance that the client doesn't
    /// have the required block header in the local database. In these scenarios, a sync to
    /// the chain tip is performed, and the required block header is retrieved.
    #[js_export(js_name = "submitNewTransaction")]
    pub async fn submit_new_transaction(
        &self,
        account_id: &AccountId,
        transaction_request: &TransactionRequest,
    ) -> Result<TransactionId, JsErr> {
        let transaction_result = self.execute_transaction(account_id, transaction_request).await?;

        let tx_id = transaction_result.id();

        let proven_transaction = self.prove_transaction(&transaction_result, None).await?;

        let submission_height =
            self.submit_proven_transaction(&proven_transaction, &transaction_result).await?;
        self.apply_transaction(&transaction_result, submission_height).await?;

        Ok(tx_id)
    }

    /// Executes a transaction specified by the request against the specified account, proves it
    /// with the user provided prover, submits it to the network, and updates the local database.
    /// It submits exactly this request: scripts the request declares through
    /// `withExpectedNtxScripts` are not registered here, so submit
    /// `newRegisterNoteScriptsTransactionRequest` first.
    ///
    /// If the transaction utilizes foreign account data, there is a chance that the client doesn't
    /// have the required block header in the local database. In these scenarios, a sync to the
    /// chain tip is performed, and the required block header is retrieved.
    #[js_export(js_name = "submitNewTransactionWithProver")]
    pub async fn submit_new_transaction_with_prover(
        &self,
        account_id: &AccountId,
        transaction_request: &TransactionRequest,
        prover: &TransactionProver,
    ) -> Result<TransactionId, JsErr> {
        let transaction_result = self.execute_transaction(account_id, transaction_request).await?;

        let tx_id = transaction_result.id();

        let proven_transaction =
            self.prove_transaction(&transaction_result, Some(prover.clone())).await?;

        let submission_height =
            self.submit_proven_transaction(&proven_transaction, &transaction_result).await?;
        self.apply_transaction(&transaction_result, submission_height).await?;

        Ok(tx_id)
    }

    /// Executes a batch of transactions across one or more local accounts, proves them
    /// individually and as a batch, submits the batch to the network, and atomically applies
    /// the per-tx updates to the local store. Returns the node's chain tip as of submission, not
    /// the block the batch commits in, which only a later sync reveals.
    ///
    /// Like the single submit, it registers no script a request declares through
    /// `withExpectedNtxScripts`.
    ///
    /// Every proof is produced inside the batch primitive by the client's built-in local prover.
    /// Unlike `submitNewTransactionWithProver`, this takes no prover, so a JS-side `proverUrl` or
    /// React `prover` setting does not apply to batches.
    ///
    /// The batch proves on whichever thread calls this. The browser `WebClient` forwards the call
    /// to its Web Worker when it has one, so a page keeps its main thread. Without a worker
    /// (`useWorker: false`, or no `Worker` in the environment), and always on a mock client, the
    /// batch proves on the calling thread and blocks it until it settles.
    ///
    /// Each [`BatchItem`] pairs the executing account with its transaction request, so the
    /// pairing is enforced at the type level — there's no way to call this with mismatched
    /// arrays.
    #[js_export(js_name = "submitNewTransactionBatch")]
    pub async fn submit_new_transaction_batch(&self, items: Vec<BatchItem>) -> Result<u32, JsErr> {
        match self.push_and_submit_batch(items).await? {
            Ok(block_number) => Ok(block_number),
            Err(failure) => {
                let js_error =
                    js_batch_submit_error(failure.error, "failed to submit transaction batch");
                #[cfg(feature = "browser")]
                append_get_key_detail(&js_error, failure.get_key_error);
                Err(js_error)
            },
        }
    }

    /// Resubmits an already-proven batch after an indeterminate admission response.
    ///
    /// Pass the `ProvenBatchSubmission` from a batch submit failure with
    /// `code: "BATCH_SUBMISSION_OUTCOME_UNKNOWN"`. The batch is resent without
    /// executing or proving again. Returns the node's chain tip on acceptance.
    #[js_export(js_name = "retryProvenBatch")]
    pub async fn retry_proven_batch(
        &self,
        submission: &ProvenBatchSubmission,
    ) -> Result<u32, JsErr> {
        self.resubmit_proven_batch(submission)
            .await?
            .map_err(|err| js_batch_submit_error(err, "failed to retry proven batch"))
    }

    /// Executes a transaction specified by the request against the specified account but does not
    /// submit it to the network nor update the local database. The returned [`TransactionResult`]
    /// retains the execution artifacts needed to continue with the transaction lifecycle.
    ///
    /// If the transaction utilizes foreign account data, there is a chance that the client doesn't
    /// have the required block header in the local database. In these scenarios, a sync to
    /// the chain tip is performed, and the required block header is retrieved.
    #[js_export(js_name = "executeTransaction")]
    pub async fn execute_transaction(
        &self,
        account_id: &AccountId,
        transaction_request: &TransactionRequest,
    ) -> Result<TransactionResult, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        #[cfg(feature = "browser")]
        if let Some(keystore) = client.authenticator() {
            keystore.clear_auth_error();
        }
        let native_request: NativeTransactionRequest = transaction_request.into();
        let fut = Box::pin(client.execute_transaction(account_id.into(), native_request));
        let result = maybe_wrap_send(fut).await;
        result.map(TransactionResult::from).map_err(|err| {
            let js_error = js_error_with_context(err, "failed to execute transaction");
            #[cfg(feature = "browser")]
            append_get_key_detail(
                &js_error,
                client.authenticator().and_then(|keystore| keystore.last_get_key_error()),
            );
            js_error
        })
    }

    /// Captures a [`ChainAnchor`] at the client's current sync height, tracking the blocks the
    /// request declares through `withBlockNumbers` and the creation blocks of its authenticated
    /// input notes, so the request can later execute against the anchor.
    ///
    /// This is the capture entry point for flows whose summary binds the reference block and that
    /// never see a successful execution at capture time. Capture the anchor first, derive the
    /// summary with `executeForSummaryAt`, and ship the anchor alongside the signed data; the same
    /// anchor then reproduces the summary during later verification and execution.
    ///
    /// A multisig proposal needs no anchor: its summary binds the block its auth args name.
    /// `feeAwareTransactionRequestBuilder` declares that bound block, so the request is previewed
    /// with `executeForSummary` and executed with `executeTransaction` at the tip once the client
    /// has synced to it. A `withFeeAwareAuth` copy declares no bound block: sync before previewing
    /// or executing it. An anchor captured for that copy does not track the bound block. An
    /// anchor at an older block fails once the node prunes that block's account state (about 50
    /// blocks).
    ///
    /// # Errors
    ///
    /// Fails with code `INVALID_CHAIN_ANCHOR` if the captured block header and blockchain peaks
    /// are inconsistent, which happens when a sync lands mid-capture. Retrying is the fix.
    #[js_export(js_name = "chainAnchorForRequest")]
    pub async fn chain_anchor_for_request(
        &self,
        transaction_request: &TransactionRequest,
    ) -> Result<ChainAnchor, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;

        let native_request: NativeTransactionRequest = transaction_request.into();
        let fut = Box::pin(client.chain_anchor_for_request(&native_request));
        maybe_wrap_send(fut)
            .await
            .map(ChainAnchor::from)
            .map_err(|err| map_anchor_err(err, "failed to capture chain anchor"))
    }

    /// Executes a transaction against the specified account using `anchor` as the reference block
    /// instead of the current sync height, without submitting it or updating the local database.
    ///
    /// When the signed transaction summary binds the reference block commitment, signatures
    /// collected over it only authorize an execution whose reference block is the one the summary
    /// was built at. This method makes such an execution reproducible on any client regardless of
    /// its sync height. A multisig summary binds the block its auth args name instead, so a
    /// multisig proposal executes at the tip with `executeTransaction`, not here.
    ///
    /// Callers holding an anchor from an untrusted source should first compare
    /// `anchor.commitment()` against an independently trusted value, e.g. the block commitment
    /// bound into the signed transaction summary.
    ///
    /// # Errors
    /// - If an authenticated input note's creation block is not tracked by the anchor.
    /// - If a block the request declares through `withBlockNumbers` is not tracked by the anchor.
    /// - If an input note was created after the anchored reference block.
    #[js_export(js_name = "executeTransactionAt")]
    pub async fn execute_transaction_at(
        &self,
        account_id: &AccountId,
        transaction_request: &TransactionRequest,
        anchor: &ChainAnchor,
    ) -> Result<TransactionResult, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        #[cfg(feature = "browser")]
        if let Some(keystore) = client.authenticator() {
            keystore.clear_auth_error();
        }
        let native_request: NativeTransactionRequest = transaction_request.into();
        let fut = Box::pin(client.execute_transaction_at(
            account_id.into(),
            native_request,
            anchor.into(),
        ));
        maybe_wrap_send(fut).await.map(TransactionResult::from).map_err(|err| {
            let js_error = map_anchor_err(err, "failed to execute transaction at anchor");
            #[cfg(feature = "browser")]
            append_get_key_detail(
                &js_error,
                client.authenticator().and_then(|keystore| keystore.last_get_key_error()),
            );
            js_error
        })
    }

    /// Executes a transaction at `anchor` and returns the `TransactionSummary` the account is
    /// being asked to authorize — the anchored counterpart of `executeForSummary`.
    ///
    /// This is what lets a co-signer verify a proposal whose summary binds the reference block:
    /// re-deriving the summary at the proposer's anchor reproduces it exactly, so it can be
    /// compared against the summary they were asked to sign. Deriving such a summary at the local
    /// sync height instead produces a different one. A multisig request from
    /// `feeAwareTransactionRequestBuilder` declares its bound block and is verified with
    /// `executeForSummary` at the tip once the client has synced to it. A `withFeeAwareAuth` copy
    /// takes no anchor either, but declares no bound block: sync before previewing or executing
    /// it. An anchor captured for that copy does not track the bound block.
    ///
    /// # Errors
    /// - If the transaction executes successfully (error code `TRANSACTION_ALREADY_AUTHORIZED`).
    /// - If there is an internal failure during execution.
    #[js_export(js_name = "executeForSummaryAt")]
    pub async fn execute_for_summary_at(
        &self,
        account_id: &AccountId,
        transaction_request: &TransactionRequest,
        anchor: &ChainAnchor,
    ) -> Result<TransactionSummary, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        #[cfg(feature = "browser")]
        let keystore = client.authenticator().cloned();
        #[cfg(feature = "browser")]
        if let Some(keystore) = keystore.as_ref() {
            keystore.clear_auth_error();
        }

        let native_request: NativeTransactionRequest = transaction_request.into();
        let fut = Box::pin(client.execute_transaction_at(
            account_id.into(),
            native_request,
            anchor.into(),
        ));
        match maybe_wrap_send(fut).await {
            Ok(_) => Err(from_str_err_with_code(
                "transaction is already fully authorized, so no transaction summary was \
                 produced during execution; submit it with executeTransactionAt against the \
                 same anchor instead",
                "TRANSACTION_ALREADY_AUTHORIZED",
            )),
            Err(ClientError::TransactionExecutorError(TransactionExecutorError::Unauthorized(
                summary,
            ))) => Ok(TransactionSummary::from(*summary)),
            Err(err) => {
                let js_error = map_anchor_err(err, "failed to execute transaction at anchor");
                #[cfg(feature = "browser")]
                append_get_key_detail(
                    &js_error,
                    keystore.as_ref().and_then(|keystore| keystore.last_get_key_error()),
                );
                Err(js_error)
            },
        }
    }

    /// Executes a transaction and returns the `TransactionSummary` the account is being asked
    /// to authorize.
    ///
    /// The summary only exists while authorization is pending: when the auth procedure aborts
    /// with the unauthorized event (e.g. a multisig below its signing threshold), the summary
    /// built during execution is returned so it can be signed out-of-band. If the transaction
    /// executes successfully it was already fully authorized, no summary is produced, and this
    /// method returns an error with code `TRANSACTION_ALREADY_AUTHORIZED` — submit the
    /// transaction with `execute` instead.
    ///
    /// Execution uses the current sync height. For a multisig request from
    /// `feeAwareTransactionRequestBuilder` or `withFeeAwareAuth` that reproduces the proposal's
    /// summary at any later tip, because the summary binds the request's bound block rather than
    /// the reference block. The client must have synced to at least that block: for a builder's
    /// request the largest of its `blockNumbers()`, while a `withFeeAwareAuth` copy does not
    /// declare it, so sync before executing the copy. Below it execution fails with "requested
    /// block N is after transaction reference block M" until the client syncs.
    ///
    /// # Errors
    /// - If the transaction executes successfully (error code `TRANSACTION_ALREADY_AUTHORIZED`).
    /// - If there is an internal failure during execution.
    #[js_export(js_name = "executeForSummary")]
    pub async fn execute_for_summary(
        &self,
        account_id: &AccountId,
        transaction_request: &TransactionRequest,
    ) -> Result<TransactionSummary, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        #[cfg(feature = "browser")]
        let keystore = client.authenticator().cloned();
        #[cfg(feature = "browser")]
        if let Some(keystore) = keystore.as_ref() {
            keystore.clear_auth_error();
        }

        let native_request: NativeTransactionRequest = transaction_request.into();
        let fut = Box::pin(client.execute_transaction(account_id.into(), native_request));
        match maybe_wrap_send(fut).await {
            Ok(_) => Err(from_str_err_with_code(
                "transaction is already fully authorized, so no transaction summary was \
                 produced during execution; submit it with execute instead",
                "TRANSACTION_ALREADY_AUTHORIZED",
            )),
            Err(ClientError::TransactionExecutorError(TransactionExecutorError::Unauthorized(
                summary,
            ))) => Ok(TransactionSummary::from(*summary)),
            Err(err) => {
                let js_error = js_error_with_context(err, "failed to execute transaction");
                #[cfg(feature = "browser")]
                append_get_key_detail(
                    &js_error,
                    keystore.as_ref().and_then(|keystore| keystore.last_get_key_error()),
                );
                Err(js_error)
            },
        }
    }

    /// Executes the provided transaction script against the specified account
    /// and returns the resulting stack output. This is a local-only "view call"
    /// that does not submit anything to the network.
    #[js_export(js_name = "executeProgram")]
    pub async fn execute_program(
        &self,
        account_id: &AccountId,
        tx_script: &TransactionScript,
        advice_inputs: &AdviceInputs,
        foreign_accounts: ForeignAccountArray,
    ) -> Result<FeltArray, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        let foreign_accounts_vec: Vec<ForeignAccount> = foreign_accounts.into();
        let foreign_accounts_map: BTreeMap<NativeAccountId, NativeForeignAccount> =
            foreign_accounts_vec
                .into_iter()
                .map(|a| {
                    let fa: NativeForeignAccount = a.into();
                    (fa.account_id(), fa)
                })
                .collect();

        let result = client
            .execute_program(
                account_id.into(),
                tx_script.into(),
                advice_inputs.into(),
                foreign_accounts_map,
            )
            .await
            .map_err(|err| js_error_with_context(err, "failed to execute program"))?;

        let felt_vec: Vec<Felt> = result.iter().map(|f| Felt::from(*f)).collect();
        Ok(felt_vec.into())
    }

    /// Generates a transaction proof using either the provided prover or the client's default
    /// prover if none is supplied.
    ///
    /// With an explicit prover this is a pure computation over the `TransactionResult` and does
    /// not touch client state, so it works on a bare `WebClient` that never ran
    /// `createClient()`. "Prover-only" hosts rely on this — e.g. a `chrome.offscreen` document
    /// that proves on its own rayon thread pool. Only the default-prover fallback requires an
    /// initialized client.
    ///
    /// Without the Web Worker shim (`useWorker: false` or no `Worker`), or on the raw
    /// wasm-bindgen binding, the browser consumes the prover: pass `prover.clone()` to keep using
    /// it. With the default worker enabled, `proveTransaction` only calls `serialize()`, so pass
    /// the prover directly.
    #[js_export(js_name = "proveTransaction")]
    pub async fn prove_transaction(
        &self,
        transaction_result: &TransactionResult,
        prover: Option<TransactionProver>,
    ) -> Result<ProvenTransaction, JsErr> {
        #[cfg(feature = "testing")]
        if prover.is_none() && self.mock_rpc_api.lock().await.is_some() {
            return LocalTransactionProver::default()
                .prove_dummy(transaction_result.native().executed_transaction().clone())
                .map(Into::into)
                .map_err(|err| js_error_with_context(err, "failed to prove transaction"));
        }

        // Resolve the prover up front and release the inner-client lock before the
        // (potentially multi-second) prove: the proof itself needs no client state, so other
        // client calls must not block on it.
        let prover_arc = if let Some(custom_prover) = prover {
            custom_prover.get_prover()
        } else {
            let mut guard = self.get_mut_inner().await;
            let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
            client.prover()
        };

        let executed_transaction = transaction_result.native().executed_transaction().clone();
        let fut = Box::pin(async move { prover_arc.prove(executed_transaction.into()).await });
        maybe_wrap_send(fut)
            .await
            .map(Into::into)
            .map_err(|err| js_error_with_context(err, "failed to prove transaction"))
    }

    #[js_export(js_name = "submitProvenTransaction")]
    pub async fn submit_proven_transaction(
        &self,
        proven_transaction: &ProvenTransaction,
        transaction_result: &TransactionResult,
    ) -> Result<u32, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        let native_proven: NativeProvenTransaction = proven_transaction.clone().into();
        client
            .submit_proven_transaction(native_proven, transaction_result.native())
            .await
            .map(|block_number| block_number.as_u32())
            .map_err(|err| js_error_with_context(err, "failed to submit proven transaction"))
    }

    /// Persists a submitted transaction and returns its pre-apply
    /// [`TransactionStoreUpdate`]. Routes through the high-level
    /// `Client::apply_transaction` so registered observers (e.g. PSWAP
    /// tracking) fire.
    #[js_export(js_name = "applyTransaction")]
    pub async fn apply_transaction(
        &self,
        transaction_result: &TransactionResult,
        submission_height: u32,
    ) -> Result<TransactionStoreUpdate, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        let height = BlockNumber::from(submission_height);

        // Build the pre-apply update for the JS return value.
        let fut =
            Box::pin(client.get_transaction_store_update(transaction_result.native(), height));
        let update = maybe_wrap_send(fut)
            .await
            .map(TransactionStoreUpdate::from)
            .map_err(|err| js_post_submit_error(err, "failed to build transaction update"))?;

        // High-level apply fires registered observers (e.g. PSWAP tracking);
        // the low-level `apply_transaction_update` would persist without them.
        let fut = Box::pin(client.apply_transaction(transaction_result.native(), height));
        maybe_wrap_send(fut)
            .await
            .map_err(|err| js_post_submit_error(err, "failed to apply transaction result"))?;

        Ok(update)
    }

    /// Records the transaction of a guarded multisig `summary`, which another party (for example
    /// Guardian) executes and submits, as a pending transaction, and returns its ID. A later sync
    /// commits or discards it, but never as stale: one that never lands is discarded once its
    /// approval expiration block passes.
    #[js_export(js_name = "insertPendingTransaction")]
    pub async fn insert_pending_transaction(
        &self,
        summary: &TransactionSummary,
    ) -> Result<TransactionId, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        let summary = NativeTransactionSummary::from(summary);
        let fut = Box::pin(client.insert_pending_transaction(&summary));
        maybe_wrap_send(fut)
            .await
            .map(Into::into)
            .map_err(|err| js_error_with_context(err, "failed to insert pending transaction"))
    }

    /// Discards a pending transaction, restoring the account and releasing its input notes.
    /// Returns `false` if there is no pending transaction with that ID.
    #[js_export(js_name = "discardPendingTransaction")]
    pub async fn discard_pending_transaction(
        &self,
        transaction_id: &TransactionId,
    ) -> Result<bool, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        let fut = Box::pin(client.discard_pending_transaction(transaction_id.into()));
        maybe_wrap_send(fut)
            .await
            .map_err(|err| js_error_with_context(err, "failed to discard pending transaction"))
    }

    /// Builds a request consuming `list_of_notes`, to be executed by `consuming_account_id`.
    ///
    /// The account is required because it is what decides whether the chain's fee conversion info
    /// is committed to the request's auth args. Committing it to a request destined for an account
    /// whose auth procedure does not read it — a no-auth or network account — makes miden-client
    /// reject the request before execution, so there is no default that is right for every caller.
    #[js_export(js_name = "newConsumeTransactionRequest")]
    pub async fn new_consume_transaction_request(
        &self,
        list_of_notes: Vec<Note>,
        consuming_account_id: &AccountId,
    ) -> Result<TransactionRequest, JsErr> {
        // Async only so the chain's fee parameters can be read; the request itself is built the
        // same way it always was. A consume is the one transaction an empty account can afford,
        // because the note's credit lands in the vault before `pay_fee` withdraws from it -- but
        // only if the conversion info is committed, or it never reaches the fee at all.
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| {
            from_str_err("Client not initialized while generating consume transaction request")
        })?;

        let consume_transaction_request = {
            let native_notes = list_of_notes
                .into_iter()
                .map(NativeNote::try_from)
                .collect::<Result<Vec<_>, _>>()
                .map_err(|err| {
                    from_str_err(&format!("Failed to convert note to native note: {err}"))
                })?;

            let builder = fee_aware_builder(client, consuming_account_id.into()).await?;
            builder.build_consume_notes(native_notes).map_err(|err| {
                from_str_err(&format!("Failed to create Consume Transaction Request: {err}"))
            })?
        };

        Ok(consume_transaction_request.into())
    }

    /// A `TransactionRequestBuilder` already declaring a fee conversion salt where `account_id`
    /// needs one to execute.
    ///
    /// Use this instead of `new TransactionRequestBuilder()` whenever the request is assembled by
    /// the caller rather than by one of the convenience constructors, and the executing account is
    /// a multisig: those reuse the fee conversion salt as their transaction summary's replay
    /// guard, so miden-client refuses to invent one and execution fails with
    /// `FeeConversionInfoRequired`.
    ///
    /// For every other account this returns an untouched builder, so it is a safe drop-in: fees
    /// are settled in the chain's native fee asset at rate 1/1 and miden-client commits that
    /// itself, under a fixed default salt, without anything being declared here.
    ///
    /// Three optional values let a caller pin what the approvers sign over, all multisig-only
    /// and all defaulted when left out.
    ///
    /// `approval_expiration_delta` expires the approvers' signatures `delta` blocks after the
    /// block the summary binds: the transaction must then be included by `bound_block + delta`
    /// or it can no longer be executed. It is bound by the summary, so neither the executing
    /// party nor a relay can shorten or extend it. Left out, the approval never expires.
    ///
    /// `fee_conversion_salt` and `bound_block_num` are what a co-signer needs to REPRODUCE a
    /// proposal rather than receive it. Left out, the salt is drawn fresh and the block is the
    /// store's sync height, which is right for the party creating the proposal and wrong for
    /// anyone rebuilding it: both are bound by the summary, so two parties who disagree on
    /// either can never derive the same one. A co-signer who has the proposer's serialized
    /// request does not need these - it carries the auth argument and its advice-map preimage.
    ///
    /// For a multisig the request executes at the current chain tip with no anchor: miden-client
    /// tracks the bound block when it executes the request, and the summary stays bound to the
    /// bound block while foreign accounts, the fee faucet among them, load at the tip. It
    /// therefore still executes after the node has pruned the bound block's account state (about
    /// 50 blocks), and `executeForSummary` without an anchor reproduces the proposal's summary
    /// at the tip. The builder also declares the bound block through `withBlockNumbers`, which
    /// only `chainAnchorForRequest` and a party's check of its sync height read. Every party runs
    /// it once its client has synced to at least the bound block, which by default is this
    /// client's sync height when the builder runs: a client below it fails at execution with
    /// "requested block N is after transaction reference block M" until it syncs, whether the
    /// block was pinned or defaulted.
    #[js_export(js_name = "feeAwareTransactionRequestBuilder")]
    pub async fn fee_aware_transaction_request_builder(
        &self,
        account_id: &AccountId,
        approval_expiration_delta: Option<u32>,
        fee_conversion_salt: Option<Word>,
        bound_block_num: Option<u32>,
    ) -> Result<TransactionRequestBuilder, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| {
            from_str_err("Client not initialized while creating a transaction request builder")
        })?;

        let overrides = MultisigAuthOverrides {
            approval_expiration_delta,
            salt: fee_conversion_salt.as_ref().map(NativeWord::from),
            bound_block_num: bound_block_num.map(BlockNumber::from),
        };
        let builder = fee_aware_builder_with(client, account_id.into(), overrides).await?;
        Ok(TransactionRequestBuilder::from_native(builder))
    }

    /// A copy of `request` that carries the auth inputs `account_id` needs to execute it.
    ///
    /// Use this when another party built the request, such as a dApp that gives a finished request
    /// to a wallet, and the executing account is a multisig. miden-client derives multisig auth
    /// args only from a declared fee conversion salt, so a request without one fails with
    /// `FeeConversionInfoRequired`. This sets the same auth args that
    /// `feeAwareTransactionRequestBuilder` declares, the way `TransactionRequest.withAuthArgs`
    /// does: the auth argument and its advice-map preimage. The auth args replace the declared fee
    /// conversion salt. Every other field of the request stays the same.
    ///
    /// For every other account this returns the request unchanged, auth argument and all, because
    /// miden-client commits the fee conversion info for those accounts itself.
    ///
    /// The three options are the same as those of `feeAwareTransactionRequestBuilder`, with the
    /// same defaults, and they are ignored for an account that is not a multisig. One difference:
    /// when `fee_conversion_salt` is left out and the request declares a salt, the auth args use
    /// the declared salt instead of a fresh one.
    ///
    /// The request does not declare the bound block as a block number. miden-client adds it when
    /// it executes the request, so the request executes at the chain tip with no anchor. An anchor
    /// from `chainAnchorForRequest` does not track the bound block, and a co-signer cannot read it
    /// from `blockNumbers()` to check its sync height, so it syncs before previewing the request.
    ///
    /// # Errors
    /// - `AUTH_ALREADY_SET` if the account is a multisig and the request already has an auth
    ///   argument that commits anything. The author of the request owns that argument, so this does
    ///   not replace it. `withAuthArgs` replaces it without this check.
    /// - Every error of `feeAwareTransactionRequestBuilder`, such as an approval expiration delta
    ///   of zero.
    #[js_export(js_name = "withFeeAwareAuth")]
    pub async fn with_fee_aware_auth(
        &self,
        request: &TransactionRequest,
        account_id: &AccountId,
        approval_expiration_delta: Option<u32>,
        fee_conversion_salt: Option<Word>,
        bound_block_num: Option<u32>,
    ) -> Result<TransactionRequest, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| {
            from_str_err("Client not initialized while adding fee-aware auth to a request")
        })?;

        let native_request = NativeTransactionRequest::from(request);
        if !requires_caller_chosen_salt(client, account_id.into()).await? {
            return Ok(native_request.into());
        }

        // `with_auth_args` replaces the auth argument, so the refusal happens here. It comes
        // before the auth args are built, because building them can draw the salt from the
        // client RNG, and a refused call must leave that stream as it was.
        if native_request.has_auth_arg() {
            return Err(from_str_err_with_code(
                "failed to add the fee-aware auth args to the request: the request already has \
                 an auth argument, which its author owns and which this does not replace",
                "AUTH_ALREADY_SET",
            ));
        }

        let overrides = MultisigAuthOverrides {
            approval_expiration_delta,
            salt: fee_conversion_salt
                .as_ref()
                .map(NativeWord::from)
                .or(native_request.fee_conversion_salt()),
            bound_block_num: bound_block_num.map(BlockNumber::from),
        };
        let auth_args = multisig_auth_args(client, overrides).await?;
        Ok(native_request.with_auth_args(&auth_args).into())
    }
}

#[cfg(feature = "nodejs")]
#[napi_derive::napi]
impl WebClient {
    #[napi(js_name = "_submitNewTransactionBatchOutcome")]
    pub async fn submit_new_transaction_batch_outcome(
        &self,
        items: Vec<BatchItem>,
    ) -> Result<NodeBatchSubmitOutcome, JsErr> {
        let result = self.push_and_submit_batch(items).await?.map_err(|failure| failure.error);
        node_batch_submit_outcome(result, "failed to submit transaction batch")
    }

    #[napi(js_name = "_retryProvenBatchOutcome")]
    pub async fn retry_proven_batch_outcome(
        &self,
        submission: &ProvenBatchSubmission,
    ) -> Result<NodeBatchSubmitOutcome, JsErr> {
        let result = self.resubmit_proven_batch(submission).await?;
        node_batch_submit_outcome(result, "failed to retry proven batch")
    }
}

/// A batch submit failure plus any `getKey` callback detail retained by the keystore, read
/// while `push_and_submit_batch` still holds the inner client lock.
struct BatchSubmitFailure {
    error: ClientError,
    #[cfg(feature = "browser")]
    get_key_error: Option<String>,
}

impl WebClient {
    async fn push_and_submit_batch(
        &self,
        items: Vec<BatchItem>,
    ) -> Result<Result<u32, BatchSubmitFailure>, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;

        // `BatchBuilder` borrows `client` until `submit`, so retained callback
        // detail is read from this keystore handle.
        #[cfg(feature = "browser")]
        let keystore = client.authenticator().cloned();
        #[cfg(feature = "browser")]
        if let Some(keystore) = keystore.as_ref() {
            keystore.clear_auth_error();
        }

        let mut builder = client.new_transaction_batch();

        for item in &items {
            let native_account_id: NativeAccountId = item.account_id().into();
            let native_req: NativeTransactionRequest = item.request().into();
            maybe_wrap_send(Box::pin(builder.push(native_account_id, native_req)))
                .await
                .map_err(|err| {
                    let js_error =
                        js_error_with_context(err, "failed to push transaction to batch");
                    #[cfg(feature = "browser")]
                    append_get_key_detail(
                        &js_error,
                        keystore.as_ref().and_then(|keystore| keystore.last_get_key_error()),
                    );
                    js_error
                })?;
        }

        Ok(maybe_wrap_send(Box::pin(builder.submit()))
            .await
            .map(|block_number| block_number.as_u32())
            .map_err(|error| BatchSubmitFailure {
                #[cfg(feature = "browser")]
                get_key_error: keystore.as_ref().and_then(|keystore| keystore.last_get_key_error()),
                error,
            }))
    }

    async fn resubmit_proven_batch(
        &self,
        submission: &ProvenBatchSubmission,
    ) -> Result<Result<u32, ClientError>, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;

        Ok(maybe_wrap_send(Box::pin(client.retry_proven_batch(submission.native())))
            .await
            .map(|block_number| block_number.as_u32()))
    }
}

fn indeterminate_batch_submission(
    err: &ClientError,
) -> Option<(ProvenBatchSubmission, Vec<String>)> {
    let ClientError::BatchBuilder(BatchBuilderError::BatchSubmissionOutcomeUnknown {
        submission,
        ..
    }) = err
    else {
        return None;
    };
    let wrapped = ProvenBatchSubmission::from_native(submission.as_ref().clone());
    let ids = wrapped.transaction_ids().into_iter().map(|id| id.to_hex()).collect();
    Some((wrapped, ids))
}

#[cfg(feature = "nodejs")]
fn node_batch_submit_outcome(
    result: Result<u32, ClientError>,
    context: &str,
) -> Result<NodeBatchSubmitOutcome, JsErr> {
    match result {
        Ok(block_number) => Ok(NodeBatchSubmitOutcome {
            block_number: Some(block_number),
            error_message: None,
            error_code: None,
            submission: None,
            transaction_ids: None,
        }),
        Err(err) => {
            let Some((wrapped, ids)) = indeterminate_batch_submission(&err) else {
                return Err(js_error_with_context(err, context));
            };
            let js_err = js_error_with_context(err, context);
            Ok(NodeBatchSubmitOutcome {
                block_number: None,
                error_message: Some(js_err.reason),
                error_code: Some(BATCH_SUBMISSION_OUTCOME_UNKNOWN.to_string()),
                submission: Some(wrapped),
                transaction_ids: Some(ids),
            })
        },
    }
}

/// Maps a batch submit/retry failure to a JS error. An indeterminate outcome
/// attaches a [`ProvenBatchSubmission`] (browser) so callers can
/// `retryProvenBatch` without re-proving. Direct Node.js callers without
/// `wrapClient` still see the prefixed code in the error message; `wrapClient`
/// uses the `_...Outcome` methods to surface `code`, `submission`, and
/// `transactionIds` matching the browser error shape.
fn js_batch_submit_error(err: ClientError, context: &str) -> JsErr {
    #[cfg(feature = "browser")]
    {
        let submission = indeterminate_batch_submission(&err);
        let js_error = js_error_with_context(err, context);
        if let Some((wrapped, ids)) = submission {
            let ids_js = js_sys::Array::new();
            for id in ids {
                ids_js.push(&JsValue::from_str(&id));
            }
            let _ =
                Reflect::set(&js_error, &JsValue::from_str("submission"), &JsValue::from(wrapped));
            let _ = Reflect::set(&js_error, &JsValue::from_str("transactionIds"), &ids_js.into());
        }
        js_error
    }

    #[cfg(feature = "nodejs")]
    {
        js_error_with_context(err, context)
    }
}

/// Appends retained getKey callback detail to a transaction error message.
///
/// Native error codes and other properties stay as the caller built them. Detail already present
/// in the message is not appended again.
#[cfg(feature = "browser")]
fn append_get_key_detail(js_error: &JsErr, callback_error: Option<String>) {
    let Some(callback_error) = callback_error else {
        return;
    };
    let message_key = JsValue::from_str("message");
    if let Ok(message) = Reflect::get(js_error, &message_key)
        && let Some(message) = message.as_string()
        && !message.contains(&callback_error)
    {
        let combined = format!("{message}: {callback_error}");
        let _ = Reflect::set(js_error, &message_key, &JsValue::from_str(&combined));
    }
}

/// Maps an anchor-path failure to a JS error, tagging every anchor rejection with a
/// machine-readable code so callers can tell one apart from a generic execution failure.
///
/// Two kinds reach this. A capture-time inconsistency: the anchor is assembled from three separate
/// store reads (sync height, that block's header, the current blockchain peaks) and validated for
/// mutual consistency, so a sync landing from another tab mid-capture yields an anchor whose parts
/// disagree. Retrying the capture is the fix, and saying so is worth doing because nothing in the
/// upstream message does.
///
/// The rest are execution-time rejections of an anchor that is internally consistent — a block the
/// anchor does not track, a reference block that does not match it, an anchor tracking more blocks
/// than a transaction may reference, or an anchored transaction the chain has already expired past.
/// Each already names its own remedy in the upstream message, and for them re-capturing unchanged
/// would loop, so the sync-race hint is deliberately not appended.
fn map_anchor_err(err: ClientError, context: &'static str) -> JsErr {
    match err {
        ClientError::ChainAnchorError(anchor_err) => {
            // Only the two mutual-consistency checks can be lost to a concurrent sync; every other
            // variant describes a property of the anchor that retrying will reproduce.
            let lost_to_concurrent_sync = matches!(
                anchor_err,
                ChainAnchorError::ChainLengthMismatch { .. }
                    | ChainAnchorError::ChainCommitmentMismatch { .. }
            );
            let message = if lost_to_concurrent_sync {
                format!(
                    "{context}: {anchor_err}; a sync may have landed during capture, so retrying \
                     is usually the fix"
                )
            } else {
                format!("{context}: {anchor_err}")
            };
            from_str_err_with_code(&message, "INVALID_CHAIN_ANCHOR")
        },
        err => js_error_with_context(err, context),
    }
}

// FEE CONVERSION INFO
// ================================================================================================

/// The standard auth components installed on `account_id`, or `None` when the account is not in
/// the store.
///
/// An empty vector means the account's auth procedure is one this crate cannot name: either
/// genuinely custom, or standard but compiled from a different miden-standards revision.
///
/// Classification reads the account's code only, and deliberately avoids `AccountInterface`: its
/// constructor asserts that exactly one auth component is present, which an account whose
/// procedures match two standard auth components fails, and `wasm32` is `panic = "abort"`, so the
/// assertion is a trap taken while the client borrow is held, poisoning the client for every later
/// call. `from_procedures` cannot panic. An account carrying a custom auth procedure, one no
/// bundled standard template claims, classifies as `CustomAuth`, which the filter leaves out.
///
/// Matching is by MAST procedure root against the locally pinned miden-standards, so an account
/// whose auth component was compiled from a different revision classifies as `CustomAuth` and
/// yields an empty vector even though its procedure is a standard one. Nothing here can tell that
/// case apart from a genuinely custom auth procedure, so it is a reason to keep this crate's
/// miden-standards pin aligned with the networks it targets rather than something to detect.
async fn standard_auth_components(
    client: &Client<crate::ClientAuth>,
    account_id: NativeAccountId,
) -> Result<Option<Vec<AccountComponentInterface>>, JsErr> {
    let Some(code) = client.get_account_code(account_id).await.map_err(|err| {
        js_error_with_context(
            err,
            &format!(
                "failed to read the code of account {account_id} to classify its auth component"
            ),
        )
    })?
    else {
        return Ok(None);
    };

    Ok(Some(
        AccountComponentInterface::from_procedures(code.procedures())
            .into_iter()
            .filter(|component| {
                matches!(
                    component,
                    AccountComponentInterface::AuthSingleSig
                        | AccountComponentInterface::AuthMultisig
                        | AccountComponentInterface::AuthMultisigSmart
                        | AccountComponentInterface::AuthGuardedMultisig
                        | AccountComponentInterface::AuthNoAuth
                        | AccountComponentInterface::AuthNetworkAccount
                )
            })
            .collect(),
    ))
}

/// Whether `account_id`'s auth component makes the FEE CONVERSION SALT the caller's to choose.
///
/// Fees are always settled in the chain's native fee asset at rate 1/1, so nobody supplies
/// conversion info any more — miden-client builds it and commits it through the auth args itself.
/// The one thing it will not invent is a salt whose value the account gives meaning to. Every
/// multisig flavour (`AuthMultisig`, `AuthMultisigSmart`, `AuthGuardedMultisig`) reuses the salt as
/// its transaction summary's replay guard, so for those the client refuses to guess and execution
/// fails with `FeeConversionInfoRequired` naming the component. Drawing one here is what keeps the
/// convenience constructors working against a multisig account.
///
/// `AuthSingleSig` deliberately answers `false`. It constrains the salt in no way, so the client
/// commits under its own fixed default — fixed precisely because the signed transaction summary
/// covers the auth args, and a fresh salt per execution would change the summary and break any
/// flow that reproduces one to verify a signature over it. Drawing a random salt for it, as this
/// crate did while conversion info was the caller's to supply, would reintroduce exactly that.
///
/// This mirrors miden-client's `FeeAuth::of`, including its PRECEDENCE: a single-sig component
/// decides the answer wherever it sits in the component list, so it is tested first and an account
/// carrying several components is classified rather than rejected. Anything else — an unrecognized
/// auth procedure, or one that pays natively like `AuthNoAuth` and `AuthNetworkAccount` — reads no
/// conversion info at all, and declaring a salt against it is refused upstream with
/// `FeeConversionInfoUnsupported`, so those answer `false` too.
///
/// A zero base fee used to be a second gate, on the grounds that miden-client skips the whole
/// fee-conversion path when the chain charges nothing and no salt is declared. 0.17 made that
/// wrong for the components this selects: a multisig auth procedure resolves its `AUTH_ARGS`
/// unconditionally - it takes the block the summary binds and the summary salt from them, and
/// only skips *creating* the fee note when the base fee is zero. Declaring nothing on a fee-free
/// chain therefore left the account with no auth args at all, and the component aborted piping a
/// preimage that was never written ("advice stack read failed").
///
/// Answers `false` when the account is not in the store, so the account-not-found error surfaces
/// on its own rather than being preempted by a fee decision about an account nothing knows
/// anything about.
async fn requires_caller_chosen_salt(
    client: &Client<crate::ClientAuth>,
    account_id: NativeAccountId,
) -> Result<bool, JsErr> {
    let Some(components) = standard_auth_components(client, account_id).await? else {
        return Ok(false);
    };

    if components
        .iter()
        .any(|component| matches!(component, AccountComponentInterface::AuthSingleSig))
    {
        return Ok(false);
    }

    Ok(components.iter().any(|component| {
        matches!(
            component,
            AccountComponentInterface::AuthMultisig
                | AccountComponentInterface::AuthMultisigSmart
                | AccountComponentInterface::AuthGuardedMultisig
        )
    }))
}

/// A request builder already carrying a fee conversion salt where the executing account needs one.
///
/// Every convenience constructor that already holds the client starts from this rather than
/// `TransactionRequestBuilder::new()`, and `feeAwareTransactionRequestBuilder` exposes it to
/// callers assembling a request themselves. `executing_account_id` names the account that will
/// execute the request, which is what decides whether a salt has to be declared for it.
///
/// For most accounts this returns an untouched builder: miden-client commits the conversion info
/// itself, under its own fixed default salt, so nothing has to be declared. Only an account that
/// gives the salt its own meaning — the multisig flavours — needs one drawn here.
///
/// One request constructor remains unable to declare a salt: `buildPswapCancelByOrder` delegates
/// request building to miden-client, which builds from a bare `TransactionRequestBuilder`, so a
/// multisig creator's cancel fails with `FeeConversionInfoRequired`. Cancelling by note through
/// `newPswapCancelTransactionRequest` is the alternative. A finished request from any other party
/// gets the same auth args through `withFeeAwareAuth`.
async fn fee_aware_builder(
    client: &mut Client<crate::ClientAuth>,
    executing_account_id: NativeAccountId,
) -> Result<NativeTransactionRequestBuilder, JsErr> {
    fee_aware_builder_with(client, executing_account_id, MultisigAuthOverrides::default()).await
}

/// What a caller may pin in a multisig's auth args instead of taking the SDK's default. Every
/// convenience constructor passes the default; only `feeAwareTransactionRequestBuilder` and
/// `withFeeAwareAuth` expose these, and every field is ignored for an account that is not a
/// multisig.
#[derive(Default)]
struct MultisigAuthOverrides {
    approval_expiration_delta: Option<u32>,
    salt: Option<NativeWord>,
    bound_block_num: Option<BlockNumber>,
}

/// `fee_aware_builder` with the caller's multisig overrides applied.
async fn fee_aware_builder_with(
    client: &mut Client<crate::ClientAuth>,
    executing_account_id: NativeAccountId,
    overrides: MultisigAuthOverrides,
) -> Result<NativeTransactionRequestBuilder, JsErr> {
    let builder = NativeTransactionRequestBuilder::new();
    let Some(auth_args) = multisig_auth_args_for(client, executing_account_id, overrides).await?
    else {
        return Ok(builder);
    };

    // The bound block is also declared as a block the transaction authenticates. miden-client
    // adds it itself when it executes the request, but `chainAnchorForRequest` reads only the
    // declared block numbers, so an anchor captured for this request tracks the bound block only
    // through this declaration.
    let bound_block_num = auth_args.bound_block_num();
    Ok(builder.auth_args(&auth_args).block_numbers([bound_block_num]))
}

/// The multisig auth args that `executing_account_id` needs in a new request, or `None` when it is
/// not a multisig. `withFeeAwareAuth` runs the same two steps with its `AUTH_ALREADY_SET` refusal
/// between them, so both attach the same values.
///
/// miden-client also derives multisig auth args from a declared fee conversion salt, but it binds
/// them to the reference block of the execution and sets no approval expiration. The SDK builds
/// them here instead, so the bound block is fixed when the request is built and the caller can
/// pin the bound block and the approval expiration. miden-client does not change auth args that
/// the request already carries.
async fn multisig_auth_args_for(
    client: &mut Client<crate::ClientAuth>,
    executing_account_id: NativeAccountId,
    overrides: MultisigAuthOverrides,
) -> Result<Option<MultisigAuthArgs>, JsErr> {
    if !requires_caller_chosen_salt(client, executing_account_id).await? {
        return Ok(None);
    }

    multisig_auth_args(client, overrides).await.map(Some)
}

/// The multisig auth args for a request built now: bound to the store's sync height, carrying the
/// caller's salt and the chain's fee conversion info.
///
/// The bound block is what the approvers sign over, and the kernel requires it at or before the
/// transaction's reference block and tracked by its partial blockchain. miden-client tracks it
/// when it executes the request, so the request executes at the bound block or any later tip.
/// Only `feeAwareTransactionRequestBuilder` also declares it through the request's block numbers,
/// which is what lets an anchor captured for the request track it; a `withFeeAwareAuth` copy does
/// not declare it. A client whose sync height is still below the bound block cannot execute it
/// yet.
///
/// The approval does not expire unless `approval_expiration_delta` asks for one.
async fn multisig_auth_args(
    client: &mut Client<crate::ClientAuth>,
    overrides: MultisigAuthOverrides,
) -> Result<MultisigAuthArgs, JsErr> {
    // One read, not two. `get_latest_block_header` itself begins with a sync-height read, so
    // taking the bound block from a separate `get_sync_height` call read it twice and let a sync
    // landing in between bind the summary to one block while reading the fee asset from another.
    // The fee asset comes from the protocol configuration the latest header commits to, which is
    // the one execution resolves. When the caller pins an older bound block the two are read from
    // different blocks; that cannot differ today, because a client registers exactly one
    // configuration and the node serves none, but this is the assumption it rests on.
    let header = client.get_latest_block_header().await.map_err(|err| {
        js_error_with_context(err, "failed to read the latest block header for the auth args")
    })?;
    let bound_block_num = overrides.bound_block_num.unwrap_or_else(|| header.block_num());
    let protocol_config = client
        .get_protocol_config(header.protocol_config_commitment())
        .await
        .map_err(|err| {
            js_error_with_context(err, "failed to read the registered protocol configuration")
        })?;

    // Validate the expiration BEFORE drawing, so no fallible step sits between the draw and the
    // return. `with_approval_expiration_delta` is fallible, and it can only run on an args value,
    // which needs a salt - so it is exercised here against a throwaway one.
    let expiration = match overrides.approval_expiration_delta {
        // Zero would mean "expired at the block it was approved at", which the kernel rejects
        // rather than reading as no expiration; refuse it where the caller can see why.
        Some(0) => {
            return Err(from_str_err(concat!(
                "approvalExpirationDelta must be at least 1 block; ",
                "omit it for an approval that does not expire",
            )));
        },
        Some(delta) => {
            let delta = NonZeroU32::new(delta).expect("zero is rejected above");
            // Validate through the upstream setter rather than re-deriving its bound here: a
            // throwaway args value proves the real call below cannot fail for this input, and
            // nothing local has to stay in step with what upstream rejects.
            MultisigAuthArgs::new(bound_block_num, NativeWord::default())
                .with_approval_expiration_delta(delta)
                .map_err(|err| {
                    js_error_with_context(err, "failed to set the multisig approval expiration")
                })?;
            Some(delta)
        },
        None => None,
    };

    // Everything that can fail has run. Draw only now, and only when the caller pinned nothing:
    // drawing and discarding would advance the client RNG, and `seed` documents that stream as
    // reproducible, so a build that errored would shift every later draw relative to one that
    // did not.
    let salt = match overrides.salt {
        Some(salt) => salt,
        None => client.rng().draw_word(),
    };

    let auth_args = MultisigAuthArgs::new(bound_block_num, salt).with_conversion_info(
        FeeConversionInfo::one_to_one(protocol_config.fee_asset_id().faucet_id()),
    );

    match expiration {
        Some(delta) => auth_args.with_approval_expiration_delta(delta).map_err(|err| {
            js_error_with_context(err, "failed to set the multisig approval expiration")
        }),
        None => Ok(auth_args),
    }
}
