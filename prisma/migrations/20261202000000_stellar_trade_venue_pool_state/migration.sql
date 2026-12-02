-- AlterTable: every trade indexed so far executed on the sale contract.
ALTER TABLE "StellarTrade" ADD COLUMN "venue" TEXT NOT NULL DEFAULT 'sale';

-- CreateTable
CREATE TABLE "StellarPoolState" (
    "assetSlug" TEXT NOT NULL,
    "venue" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "poolAddress" TEXT NOT NULL,
    "shares" BIGINT NOT NULL,
    "pay" BIGINT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StellarPoolState_pkey" PRIMARY KEY ("assetSlug","venue")
);

-- The operator's withdrawal of 2 shares from the sale stock on 2026-12-01
-- (sale.withdraw_tres, no payment) was recorded as a purchase. The indexer no
-- longer records a sale transfer without its USDC leg; remove that one row.
DELETE FROM "StellarTrade"
WHERE "txHash" = 'bcbdd889c52f2f6cbfc6751535d9240f22c15ef4d7073b283b43d16eee422bb4';
