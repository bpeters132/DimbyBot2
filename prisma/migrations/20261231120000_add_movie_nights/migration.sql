-- CreateEnum
CREATE TYPE "MovieNightStatus" AS ENUM ('scheduled', 'open', 'ended', 'cancelled', 'failed');

-- CreateTable
CREATE TABLE "MovieNightSettings" (
    "guildId" TEXT NOT NULL,
    "channelId" TEXT,
    "timeZone" TEXT,
    "mentionRoleId" TEXT,

    CONSTRAINT "MovieNightSettings_pkey" PRIMARY KEY ("guildId")
);

-- CreateTable
CREATE TABLE "MovieNight" (
    "id" SERIAL NOT NULL,
    "guildId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mediaId" TEXT,
    "mediaLabel" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "createdBy" TEXT NOT NULL,
    "hostUserIds" TEXT[],
    "status" "MovieNightStatus" NOT NULL DEFAULT 'scheduled',
    "roomId" TEXT,
    "noticeMessageId" TEXT,
    "announcementMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MovieNight_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MovieNight_status_startsAt_idx" ON "MovieNight"("status", "startsAt");

-- CreateIndex
CREATE INDEX "MovieNight_guildId_idx" ON "MovieNight"("guildId");
