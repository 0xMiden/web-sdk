use js_export_macro::js_export;
use miden_client::note::{NoteDetailsCommitment, NoteScriptRoot, Nullifier};
use miden_client::store::NoteFilter as NativeNoteFilter;

use super::note_id::NoteId;
use super::word::Word;
use crate::platform::{JsErr, from_str_err};

/// Filter options for querying notes from the store.
#[derive(Clone)]
#[js_export]
pub struct NoteFilter {
    note_type: NoteFilterTypes,
    note_ids: Option<Vec<NoteId>>,
    script_roots: Option<Vec<Word>>,
    nullifiers: Option<Vec<Word>>,
    details_commitments: Option<Vec<Word>>,
}

#[js_export]
impl NoteFilter {
    /// Creates a new filter with the matching arguments for its type.
    #[js_export(constructor)]
    pub fn new(
        note_type: NoteFilterTypes,
        note_ids: Option<Vec<NoteId>>,
        script_roots: Option<Vec<Word>>,
        nullifiers: Option<Vec<Word>>,
        details_commitments: Option<Vec<Word>>,
    ) -> NoteFilter {
        NoteFilter {
            note_type,
            note_ids,
            script_roots,
            nullifiers,
            details_commitments,
        }
    }
}

#[derive(Clone)]
#[js_export]
pub enum NoteFilterTypes {
    All,
    Consumed,
    Committed,
    Expected,
    Processing,
    List,
    Unique,
    Nullifiers,
    Unverified,
    ScriptRoots,
    DetailsCommitments,
}

// CONVERSIONS
// ================================================================================================

impl TryFrom<NoteFilter> for NativeNoteFilter {
    type Error = JsErr;

    fn try_from(filter: NoteFilter) -> Result<Self, Self::Error> {
        (&filter).try_into()
    }
}

impl TryFrom<&NoteFilter> for NativeNoteFilter {
    type Error = JsErr;

    fn try_from(filter: &NoteFilter) -> Result<Self, Self::Error> {
        Ok(match filter.note_type {
            NoteFilterTypes::All => NativeNoteFilter::All,
            NoteFilterTypes::Consumed => NativeNoteFilter::Consumed,
            NoteFilterTypes::Committed => NativeNoteFilter::Committed,
            NoteFilterTypes::Expected => NativeNoteFilter::Expected,
            NoteFilterTypes::Processing => NativeNoteFilter::Processing,
            NoteFilterTypes::List => {
                let note_ids = filter
                    .note_ids
                    .clone()
                    .ok_or_else(|| from_str_err("Note IDs required for List filter"))?;
                NativeNoteFilter::List(note_ids.iter().map(Into::into).collect())
            },
            NoteFilterTypes::Unique => {
                let note_ids = filter
                    .note_ids
                    .clone()
                    .ok_or_else(|| from_str_err("Note ID required for Unique filter"))?;

                if note_ids.len() != 1 {
                    return Err(from_str_err("Only one Note ID can be provided"));
                }

                NativeNoteFilter::Unique(note_ids.first().expect("length checked above").into())
            },
            NoteFilterTypes::Nullifiers => {
                let nullifiers = filter
                    .nullifiers
                    .clone()
                    .ok_or_else(|| from_str_err("Nullifiers required for Nullifiers filter"))?;

                NativeNoteFilter::Nullifiers(
                    nullifiers
                        .iter()
                        .map(|nullifier| Nullifier::from_raw(nullifier.into()))
                        .collect(),
                )
            },
            NoteFilterTypes::Unverified => NativeNoteFilter::Unverified,
            NoteFilterTypes::ScriptRoots => {
                let script_roots = filter
                    .script_roots
                    .clone()
                    .ok_or_else(|| from_str_err("Script roots required for ScriptRoots filter"))?;

                NativeNoteFilter::ScriptRoots(
                    script_roots
                        .iter()
                        .map(|script_root| NoteScriptRoot::from_raw(script_root.into()))
                        .collect(),
                )
            },
            NoteFilterTypes::DetailsCommitments => {
                let commitments = filter.details_commitments.as_ref().ok_or_else(|| {
                    from_str_err("Details commitments required for DetailsCommitments filter")
                })?;
                NativeNoteFilter::DetailsCommitments(
                    commitments
                        .iter()
                        .map(|word| NoteDetailsCommitment::from_raw(word.into()))
                        .collect(),
                )
            },
        })
    }
}

impl_napi_from_value!(NoteFilter);
