use alloc::vec::Vec;

use js_export_macro::js_export;
use miden_client::block::BlockNumber;
use miden_client::crypto::MmrProof as NativeMmrProof;
use miden_client::rpc::domain::sync::{ChainMmrInfo as NativeChainMmrInfo, SyncTarget};
use miden_protocol::block::SignedBlock;
use miden_protocol::vm::ExecutionProof;

use super::RpcClient;
use crate::js_error_with_context;
use crate::models::block_header::BlockHeader;
use crate::models::merkle_path::MerklePath;
use crate::models::protocol_config::ProtocolConfig;
use crate::models::word::Word;
use crate::platform::{JsBytes, JsErr, from_str_err};
use crate::utils::serialize_to_bytes;

/// Proof that a block commitment is a leaf of the chain's MMR at a given chain length.
#[derive(Clone)]
#[js_export]
pub struct MmrProof(NativeMmrProof);

#[js_export]
impl MmrProof {
    /// Returns the opened leaf, the block commitment.
    pub fn leaf(&self) -> Word {
        self.0.leaf().into()
    }

    /// Returns the leaf's position in the MMR, which is its block number.
    pub fn position(&self) -> u32 {
        u32::try_from(self.0.position()).unwrap_or(u32::MAX)
    }

    /// Returns the number of leaves the MMR held when the proof was made, the chain length.
    pub fn forest(&self) -> u32 {
        u32::try_from(self.0.forest().num_leaves()).unwrap_or(u32::MAX)
    }

    /// Returns the Merkle opening from the leaf's sibling up to, and excluding, its peak.
    #[js_export(js_name = "merklePath")]
    pub fn merkle_path(&self) -> MerklePath {
        self.0.merkle_path().clone().into()
    }

    /// Returns the index of the MMR peak the Merkle path verifies against.
    #[js_export(js_name = "peakIndex")]
    pub fn peak_index(&self) -> u32 {
        u32::try_from(self.0.peak_index()).unwrap_or(u32::MAX)
    }
}

/// A block header together with the MMR proof of its inclusion in the chain.
#[js_export]
pub struct BlockHeaderWithProof {
    header: BlockHeader,
    proof: MmrProof,
}

#[js_export]
impl BlockHeaderWithProof {
    /// Returns the block header.
    pub fn header(&self) -> BlockHeader {
        self.header.clone()
    }

    /// Returns the MMR proof for the header's block commitment.
    #[js_export(js_name = "mmrProof")]
    pub fn mmr_proof(&self) -> MmrProof {
        self.proof.clone()
    }
}

/// A signed block and any execution proof returned by the node.
#[js_export]
pub struct BlockWithProof {
    block: SignedBlock,
    proof: Option<ExecutionProof>,
}

#[js_export]
impl BlockWithProof {
    /// Returns the signed block's header.
    pub fn header(&self) -> BlockHeader {
        self.block.header().into()
    }

    /// Returns the serialized `SignedBlock`, including its body and validator signatures.
    #[js_export(js_name = "blockBytes")]
    pub fn block_bytes(&self) -> JsBytes {
        serialize_to_bytes(&self.block)
    }

    /// Returns the serialized `ExecutionProof` when the node supplied one.
    #[js_export(js_name = "proofBytes")]
    pub fn proof_bytes(&self) -> Option<JsBytes> {
        self.proof.as_ref().map(serialize_to_bytes)
    }
}

/// A node-reported chain MMR delta, target block header and validator signatures.
#[js_export]
pub struct ChainMmrInfo(NativeChainMmrInfo);

#[js_export]
impl ChainMmrInfo {
    /// Returns the caller's block height at the start of the sync.
    #[js_export(js_name = "blockFrom")]
    pub fn block_from(&self) -> u32 {
        self.0.block_from.as_u32()
    }

    /// Returns the target block height reached by the sync.
    #[js_export(js_name = "blockTo")]
    pub fn block_to(&self) -> u32 {
        self.0.block_to.as_u32()
    }

    /// Returns the block header at the target height.
    #[js_export(js_name = "blockHeader")]
    pub fn block_header(&self) -> BlockHeader {
        (&self.0.block_header).into()
    }

    /// Returns the new MMR leaf count, excluding the target block itself.
    pub fn forest(&self) -> u32 {
        self.0.block_to.as_u32()
    }

    /// Returns the ordered MMR delta words for updating authentication paths and peaks.
    pub fn delta(&self) -> Vec<Word> {
        self.0.mmr_delta.data.iter().copied().map(Into::into).collect()
    }

    /// Returns the target protocol configuration when the node supplied it.
    #[js_export(js_name = "protocolConfig")]
    pub fn protocol_config(&self) -> Option<ProtocolConfig> {
        self.0.protocol_config.clone().map(Into::into)
    }

    /// Returns the target header's serialized `BlockSignatures`.
    #[js_export(js_name = "signaturesBytes")]
    pub fn signatures_bytes(&self) -> JsBytes {
        serialize_to_bytes(&self.0.block_signatures)
    }
}

#[js_export]
impl RpcClient {
    /// Fetches a block header and the MMR proof that its commitment is part of the chain.
    ///
    /// The proof is made against the chain length the node reports in `forest()`, which can be
    /// later than the block. `getBlockHeaderByNumber` returns the header alone.
    ///
    /// @param `block_num` - The block to fetch.
    #[js_export(js_name = "getBlockHeaderWithProof")]
    pub async fn get_block_header_with_proof(
        &self,
        block_num: u32,
    ) -> Result<BlockHeaderWithProof, JsErr> {
        let (header, proof) = self
            .inner
            .get_block_header_by_number(Some(block_num.into()), true)
            .await
            .map_err(|err| js_error_with_context(err, "failed to get block header with proof"))?;
        let proof = proof.ok_or_else(|| from_str_err("the node returned no MMR proof"))?;

        Ok(BlockHeaderWithProof {
            header: header.into(),
            proof: MmrProof(proof),
        })
    }

    /// Fetches a signed block and optionally requests its execution proof.
    /// A proof can be absent when requested if the node has yet to prove the block.
    /// The combined decoded block and proof RPC response is limited to 16 MiB.
    /// The returned block, signatures and proof need independent authentication against trusted
    /// chain state when used for verification.
    /// @param `block_num` - Block height to fetch.
    /// @param `include_proof` - Whether to request the execution proof. Defaults to `false`.
    #[js_export(js_name = "getBlockByNumber")]
    pub async fn get_block_by_number(
        &self,
        block_num: u32,
        include_proof: Option<bool>,
    ) -> Result<BlockWithProof, JsErr> {
        if let Some(genesis) = self.inner.has_genesis_commitment() {
            self.block_rpc.set_genesis_commitment(genesis).await.map_err(|err| {
                js_error_with_context(err, "failed to configure block RPC genesis")
            })?;
        }

        let (block, proof) = self
            .block_rpc
            .get_block_by_number(block_num.into(), include_proof.unwrap_or(false))
            .await
            .map_err(|err| js_error_with_context(err, "failed to get block by number"))?;

        Ok(BlockWithProof { block, proof })
    }

    /// Fetches the MMR delta and signed header at the requested tip.
    /// When advancing, the delta applies to an MMR that already includes the current block.
    /// Authenticate the signatures and delta against trusted chain state before using the result
    /// for independent verification.
    /// @param `current_block_height` - Last block already tracked by the caller.
    /// @param proven - Use the proven tip when `true`, or the committed tip by default.
    #[js_export(js_name = "syncChainMmr")]
    pub async fn sync_chain_mmr(
        &self,
        current_block_height: u32,
        proven: Option<bool>,
    ) -> Result<ChainMmrInfo, JsErr> {
        let current_block_height = BlockNumber::from(current_block_height);
        let target = if proven.unwrap_or(false) {
            SyncTarget::ProvenChainTip
        } else {
            SyncTarget::CommittedChainTip
        };
        let info = self
            .inner
            .sync_chain_mmr(current_block_height, target)
            .await
            .map_err(|err| js_error_with_context(err, "failed to sync chain MMR"))?;
        if info.block_from != current_block_height
            || info.block_to < current_block_height
            || info.block_header.block_num() != info.block_to
            || info.mmr_delta.forest.num_leaves() != info.block_to.as_usize()
        {
            return Err(from_str_err("failed to sync chain MMR: inconsistent block range"));
        }

        Ok(ChainMmrInfo(info))
    }
}
