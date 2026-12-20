SET SESSION lock_wait_timeout = 5;
ALTER TABLE TeamFeed ADD COLUMN sortTimeMs BIGINT NULL, ALGORITHM=INSTANT;

ALTER TABLE TeamFeed
  ADD INDEX feed_group_page (groupID, deletedAt, sortTimeMs, feedID),
  ADD INDEX feed_project_page (groupID, projectID, deletedAt, sortTimeMs, feedID),
  ALGORITHM=INPLACE, LOCK=NONE;
