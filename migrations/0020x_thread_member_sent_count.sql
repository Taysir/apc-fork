/* GET /threads reports how many messages each participant sent in a thread. Counting
   messages per member on every list request makes rows read grow with history, so the
   count is kept on the membership row instead. Triggers maintain it for every write path
   (API batches, direct SQL, future deletes or moves), so application code only reads it.
   Invariant: thread_members.sent_count = COUNT(*) of messages with that thread and sender. */
ALTER TABLE thread_members ADD COLUMN sent_count INTEGER NOT NULL DEFAULT 0;

/* A membership created after the principal already has messages in the thread (legacy
   rows, re-joins, or an observer whose message predates the membership row) starts from
   the real count. The WHEN clause keeps ordinary joins, which have no messages, write-free. */
CREATE TRIGGER thread_members_sent_count_join
AFTER INSERT ON thread_members
WHEN NEW.sent_count IS NOT (SELECT COUNT(*) FROM messages WHERE thread_id = NEW.thread_id AND sender_id = NEW.principal_id)
BEGIN
  UPDATE thread_members SET sent_count = (SELECT COUNT(*) FROM messages WHERE thread_id = NEW.thread_id AND sender_id = NEW.principal_id)
  WHERE thread_id = NEW.thread_id AND principal_id = NEW.principal_id;
END;

CREATE TRIGGER messages_sent_count_insert
AFTER INSERT ON messages
BEGIN
  UPDATE thread_members SET sent_count = sent_count + 1
  WHERE thread_id = NEW.thread_id AND principal_id = NEW.sender_id;
END;

CREATE TRIGGER messages_sent_count_delete
AFTER DELETE ON messages
BEGIN
  UPDATE thread_members SET sent_count = sent_count - 1
  WHERE thread_id = OLD.thread_id AND principal_id = OLD.sender_id AND sent_count > 0;
END;

CREATE TRIGGER messages_sent_count_move
AFTER UPDATE OF thread_id, sender_id ON messages
WHEN OLD.thread_id IS NOT NEW.thread_id OR OLD.sender_id IS NOT NEW.sender_id
BEGIN
  UPDATE thread_members SET sent_count = sent_count - 1
  WHERE thread_id = OLD.thread_id AND principal_id = OLD.sender_id AND sent_count > 0;
  UPDATE thread_members SET sent_count = sent_count + 1
  WHERE thread_id = NEW.thread_id AND principal_id = NEW.sender_id;
END;

/* Backfill after the triggers exist so no message can fall between the two steps. */
UPDATE thread_members SET sent_count = (
  SELECT COUNT(*) FROM messages WHERE thread_id = thread_members.thread_id AND sender_id = thread_members.principal_id
);
