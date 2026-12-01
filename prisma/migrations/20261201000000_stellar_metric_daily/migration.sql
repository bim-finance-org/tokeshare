-- CreateTable
CREATE TABLE "StellarMetricDaily" (
    "network" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "tvl" BIGINT NOT NULL,
    "tokenizedValue" BIGINT NOT NULL,
    "holders" INTEGER NOT NULL,
    "transactions" INTEGER NOT NULL,
    "volume" BIGINT NOT NULL,
    "distributed" BIGINT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StellarMetricDaily_pkey" PRIMARY KEY ("network","day")
);
