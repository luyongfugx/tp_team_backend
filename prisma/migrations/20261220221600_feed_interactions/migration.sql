CREATE TABLE `FeedInteractionRevision` (
    `feedID` VARCHAR(191) NOT NULL,
    `comments` BIGINT NOT NULL DEFAULT 0,
    `likes` BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (`feedID`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
