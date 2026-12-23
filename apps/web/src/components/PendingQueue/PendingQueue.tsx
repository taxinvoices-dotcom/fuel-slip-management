import { useEffect, useState } from 'react';
import { duplicateQuestion } from '../../lib/duplicateMessage.ts';
import {
  confirmDuplicateSend,
  discardQueueItem,
  listQueue,
  retryQueueItem,
  subscribeQueue,
  type QueueItem,
} from '../../lib/sendQueue.ts';
import { Button } from '../Button/Button.tsx';
import { Modal } from '../Modal/Modal.tsx';
import './PendingQueue.css';

/**
 * WHY: a slip that is still on the phone must stay visible after the driver leaves
 * the submit screen. The badge opens the waiting list, and a duplicate question
 * can still be answered if it arrived after the form was closed.
 */
export function PendingQueue() {
  const [items, setItems] = useState<QueueItem[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void listQueue().then((next) => {
        if (!cancelled) {
          setItems(next);
        }
      });
    };
    refresh();
    const unsubscribe = subscribeQueue(() => {
      refresh();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const duplicate = items.find((item) => item.state === 'needs_confirm' && item.duplicate);

  return (
    <>
      {items.length > 0 ? (
        <button
          type="button"
          className="pending-queue__badge"
          onClick={() => {
            setOpen(true);
          }}
        >
          Waiting {items.length}
        </button>
      ) : null}
      <Modal
        open={open}
        title="Slips waiting to send"
        onClose={() => {
          setOpen(false);
        }}
      >
        {items.length === 0 ? <p>No slips are waiting.</p> : null}
        <ul className="pending-queue__list">
          {items.map((item) => (
            <li key={item.id} className="pending-queue__item">
              <p>
                R{item.fields.amount}
                {item.state === 'failed' && item.lastError ? `. ${item.lastError}` : ''}
                {item.state === 'needs_confirm' ? '. Needs your answer' : ''}
                {item.state === 'pending' || item.state === 'sending'
                  ? '. Saved on your phone'
                  : ''}
              </p>
              <div className="pending-queue__actions">
                {item.state !== 'needs_confirm' ? (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      void retryQueueItem(item.id);
                    }}
                  >
                    Retry
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="danger"
                  onClick={() => {
                    void discardQueueItem(item.id);
                  }}
                >
                  Discard
                </Button>
              </div>
            </li>
          ))}
        </ul>
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            setOpen(false);
          }}
        >
          Close
        </Button>
      </Modal>
      {duplicate?.duplicate ? (
        <Modal
          open
          title="Is this a new slip?"
          onClose={() => {
            void discardQueueItem(duplicate.id);
          }}
        >
          <p>{duplicateQuestion(duplicate.duplicate.uploadedAt, duplicate.duplicate.amount)}</p>
          <div className="pending-queue__actions">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                void discardQueueItem(duplicate.id);
              }}
            >
              No, cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                void confirmDuplicateSend(duplicate.id);
              }}
            >
              Yes, send it
            </Button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
