-- CreateTable
CREATE TABLE "CctpTransfer" (
    "id" TEXT NOT NULL,
    "stellarNetwork" TEXT NOT NULL,
    "sourceChain" TEXT NOT NULL,
    "sourceDomain" INTEGER NOT NULL,
    "burnTxHash" TEXT NOT NULL,
    "evmSender" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'burned',
    "mintTxHash" TEXT,
    "lastError" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CctpTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CctpTransfer_stellarNetwork_sourceDomain_burnTxHash_key" ON "CctpTransfer"("stellarNetwork", "sourceDomain", "burnTxHash");

-- CreateIndex
CREATE INDEX "CctpTransfer_recipient_idx" ON "CctpTransfer"("recipient");

-- CreateIndex
CREATE INDEX "CctpTransfer_status_idx" ON "CctpTransfer"("status");
