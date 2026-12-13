-- utf8mb4 VARCHAR(191) already uses two length bytes; widening can run online.
-- Do not fall back to COPY: Photo is a large, actively written production table.
SET SESSION lock_wait_timeout = 5;
ALTER TABLE `Photo` MODIFY `location` VARCHAR(4096) NULL, ALGORITHM=INPLACE, LOCK=NONE;
