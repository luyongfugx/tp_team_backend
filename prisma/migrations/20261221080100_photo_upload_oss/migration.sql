SET SESSION lock_wait_timeout = 5;
ALTER TABLE Photo
  ADD INDEX photo_upload_oss (groupID, userID, projectID, ossFileName, deletedAt, createdAt),
  ALGORITHM=INPLACE, LOCK=NONE;
