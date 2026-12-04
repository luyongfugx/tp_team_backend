CREATE TABLE `AILogoJob` (
    `id` VARCHAR(80) NOT NULL,
    `ownerHash` CHAR(64) NOT NULL,
    `inputHash` CHAR(64) NOT NULL,
    `inputJSON` LONGTEXT NULL,
    `objectKey` VARCHAR(200) NOT NULL,
    `resultSHA` CHAR(64) NULL,
    `resultBytes` INTEGER NULL,
    `status` VARCHAR(24) NOT NULL,
    `errorCode` VARCHAR(80) NULL,
    `leaseToken` VARCHAR(80) NULL,
    `leaseUntil` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    INDEX `AILogoJob_status_createdAt_idx` (`status`, `createdAt`),
    INDEX `AILogoJob_expiresAt_idx` (`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE TABLE `AILogoJobGate` (
    `id` INTEGER NOT NULL,
    `revision` INTEGER NOT NULL DEFAULT 0,
    `windowStart` DATETIME(3) NOT NULL,
    `count` INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
INSERT INTO `AILogoJobGate` (`id`, `windowStart`) VALUES (1, CURRENT_TIMESTAMP(3));
