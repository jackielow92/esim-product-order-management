-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('WEBSITE', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "ProductType" AS ENUM ('DAILY_PACK', 'DATA_PACK');

-- CreateEnum
CREATE TYPE "ListingStatus" AS ENUM ('DRAFT', 'ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "PriceChangeSource" AS ENUM ('ADMIN_OVERRIDE', 'OVERRIDE_CLEARED', 'RULE_CHANGE', 'COST_CHANGE');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'DONE', 'FAILED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('RECEIVED', 'FULFILLING', 'FULFILLED', 'ATTENTION', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "EsimUnitStatus" AS ENUM ('PENDING', 'PURCHASING', 'ISSUED', 'DELIVERED', 'FAILED', 'CANCELLED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "AttemptStatus" AS ENUM ('PENDING', 'ACCEPTED', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'SENT', 'FAILED');

-- CreateEnum
CREATE TYPE "RefundSource" AS ENUM ('WEBSITE_BUYER', 'SHOPEE_CANCELLATION', 'SHOPEE_RETURN', 'LAZADA_CANCELLATION', 'LAZADA_REVERSE', 'ADMIN');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('PENDING_REVIEW', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "UsageStage" AS ENUM ('NOT_PURCHASED', 'NOT_ACTIVATED', 'IN_USE', 'ENDED');

-- CreateEnum
CREATE TYPE "ProviderCreditStatus" AS ENUM ('NOT_APPLICABLE', 'TO_REQUEST', 'REQUESTED', 'RECORDED');

-- CreateEnum
CREATE TYPE "FinanceSource" AS ENUM ('SHOPEE_ESCROW', 'LAZADA_FINANCE', 'WEBSITE_PSP');

-- CreateTable
CREATE TABLE "Destination" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "countryCodes" TEXT[],

    CONSTRAINT "Destination_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "ProviderProduct" (
    "id" SERIAL NOT NULL,
    "productCode" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "productType" "ProductType" NOT NULL,
    "destinationCode" TEXT NOT NULL,
    "countryCodes" TEXT[],
    "dataGb" DECIMAL(10,3),
    "isUnlimited" BOOLEAN NOT NULL DEFAULT false,
    "usageDays" INTEGER NOT NULL,
    "validityDays" INTEGER NOT NULL,
    "periodType" INTEGER,
    "activeType" TEXT NOT NULL,
    "cardType" TEXT,
    "netPriceUsd" DECIMAL(28,2) NOT NULL,
    "onSale" BOOLEAN NOT NULL DEFAULT true,
    "lastModifiedAt" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "raw" JSONB NOT NULL,

    CONSTRAINT "ProviderProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Listing" (
    "id" SERIAL NOT NULL,
    "channel" "Channel" NOT NULL,
    "groupKey" TEXT NOT NULL,
    "destinationCode" TEXT NOT NULL,
    "productType" "ProductType" NOT NULL,
    "title" TEXT NOT NULL,
    "tier1Name" TEXT NOT NULL,
    "tier1Options" TEXT[],
    "tier2Name" TEXT NOT NULL,
    "tier2Options" TEXT[],
    "externalItemId" TEXT,
    "status" "ListingStatus" NOT NULL DEFAULT 'DRAFT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Listing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListingVariation" (
    "id" SERIAL NOT NULL,
    "listingId" INTEGER NOT NULL,
    "channel" "Channel" NOT NULL,
    "providerProductId" INTEGER NOT NULL,
    "tier1Value" TEXT NOT NULL,
    "tier2Value" TEXT NOT NULL,
    "sellerSku" TEXT NOT NULL,
    "externalSkuId" TEXT,
    "priceOverrideMyr" DECIMAL(12,2),
    "lastPushedPriceMyr" DECIMAL(12,2),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ListingVariation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListingExclusion" (
    "id" SERIAL NOT NULL,
    "channel" "Channel" NOT NULL,
    "providerProductId" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ListingExclusion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PricingRule" (
    "id" SERIAL NOT NULL,
    "channel" "Channel",
    "fxUsdMyr" DECIMAL(12,6) NOT NULL,
    "markup" DECIMAL(8,4) NOT NULL,
    "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PricingRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PriceChange" (
    "id" SERIAL NOT NULL,
    "variationId" INTEGER NOT NULL,
    "oldPriceMyr" DECIMAL(12,2),
    "newPriceMyr" DECIMAL(12,2) NOT NULL,
    "source" "PriceChangeSource" NOT NULL,
    "changedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PriceChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PricePushJob" (
    "id" SERIAL NOT NULL,
    "variationId" INTEGER NOT NULL,
    "channel" "Channel" NOT NULL,
    "priceMyr" DECIMAL(12,2) NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRunAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "doneAt" TIMESTAMP(3),

    CONSTRAINT "PricePushJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" SERIAL NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalOrderId" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'RECEIVED',
    "channelStatus" TEXT,
    "buyerName" TEXT,
    "buyerEmail" TEXT,
    "buyerRef" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'MYR',
    "buyerPaidMyr" DECIMAL(12,2) NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL,
    "paidAt" TIMESTAMP(3),
    "raw" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "lineRef" TEXT NOT NULL,
    "variationId" INTEGER,
    "providerProductId" INTEGER NOT NULL,
    "sellerSku" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPriceMyr" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EsimUnit" (
    "id" SERIAL NOT NULL,
    "orderItemId" INTEGER NOT NULL,
    "unitIndex" INTEGER NOT NULL,
    "status" "EsimUnitStatus" NOT NULL DEFAULT 'PENDING',
    "providerOrderNo" TEXT,
    "iccid" TEXT,
    "qrCode" TEXT,
    "latestActivationTime" TIMESTAMP(3),
    "providerOrderStatus" TEXT,
    "profileState" TEXT,
    "activatedAt" TIMESTAMP(3),
    "costUsd" DECIMAL(28,2),
    "fxUsdMyr" DECIMAL(12,6),
    "issuedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EsimUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchaseAttempt" (
    "id" SERIAL NOT NULL,
    "unitId" INTEGER NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "channelOrderNo" TEXT NOT NULL,
    "status" "AttemptStatus" NOT NULL DEFAULT 'PENDING',
    "providerOrderNo" TEXT,
    "sendCount" INTEGER NOT NULL DEFAULT 0,
    "nextSendAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PurchaseAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderWebhookEvent" (
    "id" SERIAL NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "eventType" INTEGER,
    "signatureValid" BOOLEAN NOT NULL,
    "payload" JSONB NOT NULL,
    "receiveCount" INTEGER NOT NULL DEFAULT 1,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "processingError" TEXT,

    CONSTRAINT "ProviderWebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeliveryMessage" (
    "id" SERIAL NOT NULL,
    "unitId" INTEGER NOT NULL,
    "channel" "Channel" NOT NULL,
    "method" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "recipient" TEXT,
    "payload" JSONB NOT NULL,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeliveryMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "channel" "Channel" NOT NULL,
    "source" "RefundSource" NOT NULL,
    "externalRefundId" TEXT,
    "status" "RefundStatus" NOT NULL,
    "buyerRefundMyr" DECIMAL(12,2) NOT NULL,
    "reason" TEXT,
    "decidedBy" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefundUnit" (
    "id" SERIAL NOT NULL,
    "refundId" INTEGER NOT NULL,
    "unitId" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "usageStage" "UsageStage" NOT NULL,
    "buyerRefundMyr" DECIMAL(12,2) NOT NULL,
    "providerCreditStatus" "ProviderCreditStatus" NOT NULL,
    "providerTicketRef" TEXT,
    "providerCreditUsd" DECIMAL(28,2),
    "providerCreditAt" TIMESTAMP(3),
    "providerCreditBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefundUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChannelFinanceEntry" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "source" "FinanceSource" NOT NULL,
    "type" TEXT NOT NULL,
    "amountMyr" DECIMAL(12,2) NOT NULL,
    "externalRef" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "raw" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChannelFinanceEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderProduct_productCode_key" ON "ProviderProduct"("productCode");

-- CreateIndex
CREATE INDEX "ProviderProduct_destinationCode_productType_idx" ON "ProviderProduct"("destinationCode", "productType");

-- CreateIndex
CREATE INDEX "Listing_channel_destinationCode_idx" ON "Listing"("channel", "destinationCode");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_groupKey_key" ON "Listing"("channel", "groupKey");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_externalItemId_key" ON "Listing"("channel", "externalItemId");

-- CreateIndex
CREATE INDEX "ListingVariation_channel_externalSkuId_idx" ON "ListingVariation"("channel", "externalSkuId");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_channel_providerProductId_key" ON "ListingVariation"("channel", "providerProductId");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_channel_sellerSku_key" ON "ListingVariation"("channel", "sellerSku");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_listingId_tier1Value_tier2Value_key" ON "ListingVariation"("listingId", "tier1Value", "tier2Value");

-- CreateIndex
CREATE UNIQUE INDEX "ListingExclusion_channel_providerProductId_key" ON "ListingExclusion"("channel", "providerProductId");

-- CreateIndex
CREATE INDEX "PricingRule_channel_effectiveFrom_idx" ON "PricingRule"("channel", "effectiveFrom");

-- CreateIndex
CREATE INDEX "PriceChange_variationId_createdAt_idx" ON "PriceChange"("variationId", "createdAt");

-- CreateIndex
CREATE INDEX "PricePushJob_status_nextRunAt_idx" ON "PricePushJob"("status", "nextRunAt");

-- CreateIndex
CREATE INDEX "Order_channel_placedAt_idx" ON "Order"("channel", "placedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_channel_externalOrderId_key" ON "Order"("channel", "externalOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_orderId_lineRef_key" ON "OrderItem"("orderId", "lineRef");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_providerOrderNo_key" ON "EsimUnit"("providerOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_iccid_key" ON "EsimUnit"("iccid");

-- CreateIndex
CREATE INDEX "EsimUnit_status_idx" ON "EsimUnit"("status");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_orderItemId_unitIndex_key" ON "EsimUnit"("orderItemId", "unitIndex");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_idempotencyKey_key" ON "PurchaseAttempt"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_channelOrderNo_key" ON "PurchaseAttempt"("channelOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_providerOrderNo_key" ON "PurchaseAttempt"("providerOrderNo");

-- CreateIndex
CREATE INDEX "PurchaseAttempt_status_nextSendAt_idx" ON "PurchaseAttempt"("status", "nextSendAt");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_unitId_attemptNo_key" ON "PurchaseAttempt"("unitId", "attemptNo");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderWebhookEvent_dedupeKey_key" ON "ProviderWebhookEvent"("dedupeKey");

-- CreateIndex
CREATE UNIQUE INDEX "DeliveryMessage_dedupeKey_key" ON "DeliveryMessage"("dedupeKey");

-- CreateIndex
CREATE INDEX "Refund_orderId_idx" ON "Refund"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_channel_externalRefundId_key" ON "Refund"("channel", "externalRefundId");

-- CreateIndex
CREATE INDEX "RefundUnit_unitId_idx" ON "RefundUnit"("unitId");

-- CreateIndex
CREATE UNIQUE INDEX "RefundUnit_refundId_unitId_key" ON "RefundUnit"("refundId", "unitId");

-- CreateIndex
CREATE INDEX "ChannelFinanceEntry_orderId_idx" ON "ChannelFinanceEntry"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "ChannelFinanceEntry_source_externalRef_key" ON "ChannelFinanceEntry"("source", "externalRef");

-- AddForeignKey
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_destinationCode_fkey" FOREIGN KEY ("destinationCode") REFERENCES "Destination"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_destinationCode_fkey" FOREIGN KEY ("destinationCode") REFERENCES "Destination"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_providerProductId_fkey" FOREIGN KEY ("providerProductId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingExclusion" ADD CONSTRAINT "ListingExclusion_providerProductId_fkey" FOREIGN KEY ("providerProductId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PriceChange" ADD CONSTRAINT "PriceChange_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "ListingVariation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PricePushJob" ADD CONSTRAINT "PricePushJob_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "ListingVariation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "ListingVariation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_providerProductId_fkey" FOREIGN KEY ("providerProductId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EsimUnit" ADD CONSTRAINT "EsimUnit_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseAttempt" ADD CONSTRAINT "PurchaseAttempt_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeliveryMessage" ADD CONSTRAINT "DeliveryMessage_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundUnit" ADD CONSTRAINT "RefundUnit_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundUnit" ADD CONSTRAINT "RefundUnit_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChannelFinanceEntry" ADD CONSTRAINT "ChannelFinanceEntry_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written: Prisma cannot express partial indexes in the schema.
-- An eSIM can be in at most one active refund (a rejected refund sets active = false).
CREATE UNIQUE INDEX "RefundUnit_unitId_active_key" ON "RefundUnit"("unitId") WHERE "active";

-- Money and counts that must never go negative / out of range.
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_quantity_positive" CHECK ("quantity" > 0);
ALTER TABLE "RefundUnit" ADD CONSTRAINT "RefundUnit_providerCredit_nonnegative" CHECK ("providerCreditUsd" IS NULL OR "providerCreditUsd" >= 0);
ALTER TABLE "RefundUnit" ADD CONSTRAINT "RefundUnit_buyerRefund_nonnegative" CHECK ("buyerRefundMyr" >= 0);
