-- No table copy or backfill. Fail promptly if another session holds a metadata lock.
SET SESSION lock_wait_timeout = 5;
ALTER TABLE `TeamMember` ADD COLUMN `latestPhotoIntervalOverflowMs` BIGINT NULL, ALGORITHM=INSTANT;
