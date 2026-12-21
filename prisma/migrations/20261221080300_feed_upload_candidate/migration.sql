SET SESSION lock_wait_timeout = 5;
ALTER TABLE TeamFeed
  ADD INDEX feed_upload_candidate (groupID, createdByUserID, projectID, feedType, deletedAt, sortTimeMs),
  ALGORITHM=INPLACE, LOCK=NONE;
