/* GET /threads computes per-member sent_count. Without this index each member's count scans
   all of that sender's messages across every thread (rows read grow with members x messages).
   With it the count is a covering-index range scan inside one thread. threads.message_count
   (maintained on every insert) replaces the per-request COUNT(*) over messages. */
CREATE INDEX IF NOT EXISTS messages_thread_sender ON messages(thread_id, sender_id);
