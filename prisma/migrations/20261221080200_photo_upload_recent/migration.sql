SET SESSION lock_wait_timeout = 5;
ALTER TABLE Photo
  ADD INDEX photo_upload_recent (groupID, userID, projectID, deletedAt, createdAt),
  ALGORITHM=INPLACE, LOCK=NONE;
