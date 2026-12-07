pub(crate) mod tests_common;

use std::time::Duration;

use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinError;
use tokio::time::timeout;
use tokio_metrics::TaskMonitor;

use hyperlane_base::db::{test_utils, HyperlaneRocksDB};
use hyperlane_core::{
    HyperlaneDomain, KnownHyperlaneDomain, PendingOperationStatus, QueueOperation, H256,
};

use super::MessageProcessor;
use tests_common::{create_test_metrics, MockQueueOperation};

/// Runs a processor for `destination`, hands it one operation and returns how
/// the processor's task ended. The mock's `prepare` is unimplemented, so the
/// processor's prepare task panics on the operation.
async fn end_after_a_task_panics(destination: HyperlaneDomain) -> Result<(), JoinError> {
    let dir = tempfile::tempdir().unwrap();
    let db = test_utils::setup_db(dir.path().to_str().unwrap().to_owned());
    let (retry_tx, _) = broadcast::channel(1);
    let (tx, rx) = mpsc::unbounded_channel();
    let processor = MessageProcessor::new(
        destination.clone(),
        rx,
        &retry_tx,
        create_test_metrics(),
        1,
        None,
        TaskMonitor::new(),
        None,
        HyperlaneRocksDB::new(&destination, db),
    );
    let handle = processor.spawn();

    let op: QueueOperation = Box::new(MockQueueOperation::new(
        H256::zero(),
        PendingOperationStatus::FirstPrepareAttempt,
        destination,
    ));
    tx.send(op).unwrap();

    timeout(Duration::from_secs(10), handle)
        .await
        .expect("the processor should end once a task panics")
}

#[tokio::test]
async fn test_midnight_processor_ends_with_the_panic_of_its_task() {
    let end = end_after_a_task_panics(KnownHyperlaneDomain::Midnight.into()).await;

    assert!(end.unwrap_err().is_panic());
}

#[tokio::test]
async fn test_other_processor_logs_the_panic_of_its_task_and_ends() {
    let end = end_after_a_task_panics(HyperlaneDomain::new_test_domain("test")).await;

    assert!(end.is_ok());
}
